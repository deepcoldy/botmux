import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { InternalTaskTransport, InternalTaskWorkerInbox, type InternalTaskWireWrite } from '../src/services/internal-task-transport.js';
import {InternalAgentRegistry} from '../src/services/internal-agent-registry.js';
import {InternalTaskCapacity} from '../src/services/internal-task-capacity.js';
import { InternalTaskOutbox } from '../src/services/internal-task-outbox.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import type { InternalTaskControl } from '../src/core/internal-task-control.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs:string[]=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function dir(){const p=mkdtempSync(join(tmpdir(),'outbox-independent-'));dirs.push(p);return p;}
// These tests target business-operation and provider-receipt fences, not a
// one-slot queue. Use real source admission with capacity two so removing the
// operation fence still produces the forbidden second OFFER in its mutation.
function controlFor(root:string,task:()=>unknown):InternalTaskControl{
 const registry=new InternalAgentRegistry([{appId:'cli_worker',name:'worker',hostId:'host',enabled:true,domains:['code'],responsibilities:'analysis',models:['model'],tools:[],skills:[],taskTypes:['code'],inputContract:'text',outputContract:'text',originalUserAuth:true,capacity:2}],{hostId:'host',isLocalApp:()=>true});
 registry.observe('cli_worker',{observedAt:Date.now(),expiresAt:Date.now()+60000,online:true,running:0,capacity:2});
 return {task,registry,capacity:new InternalTaskCapacity(root,'host')} as unknown as InternalTaskControl;
}
const config={appId:'cli_main',fixedChatId:'oc_internal',peers:[{appId:'cli_worker',openId:'ou_worker'}]};
const envelope:InternalTaskEnvelope={version:1,eventId:'offer',kind:'OFFER',taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'cli_main',targetAppId:'cli_worker',executionChatId:'oc_internal',executionRootId:'om_topic',payload:{}};
it('does not lose an OFFER behind regenerated preparation after a provider receipt was lost',async()=>{
 const root=dir(),runtime=new InternalTaskRuntimeStore(root,'cli_main');
 const contract={taskId:'task',operationId:'op',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'cli_worker'};
 runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[contract]});
 let offers=0;
 const write=vi.fn(async(input:InternalTaskWireWrite)=>{if(!input.rootId)return 'om_topic';if(++offers===1)throw new Error('provider receipt lost after acceptance');return 'om_offer';});
 const control=controlFor(root,()=>({origin:{},spec:{taskId:'task'},contract}));
 let preparations=0;const errors:unknown[]=[];
 const outbox=new InternalTaskOutbox({appId:'cli_main',runtime,control,transport:new InternalTaskTransport(root,config,{write}),prepareOffer:async()=>({authorityRef:`lease-${++preparations}`}),wake:async()=>{},onError:(_id,error)=>errors.push(error)});
 await outbox.tick();await outbox.tick();outbox.stop();
 expect(runtime.pendingActions('parent').filter(action=>action.kind==='offer')).toEqual([]);
 expect(write.mock.calls.filter(([input])=>!!input.rootId)).toHaveLength(2);
});
it('a cancelled offer remains unclaimable after an old starting lease returns',()=>{
 const root=dir(),inbox=new InternalTaskWorkerInbox(root,'cli_worker');inbox.acceptControl(envelope,'a'.repeat(64));
 const first=inbox.claimOffers(0)[0];const second=new InternalTaskWorkerInbox(root,'cli_worker').claimOffers(120001)[0];
 expect(first.sessionId).toBe(second.sessionId);expect(inbox.completeStart(first)).toBe(false);
 inbox.acceptControl({...envelope,eventId:'cancel',kind:'CANCEL'},'b'.repeat(64));
 expect(inbox.completeStart(second)).toBe(false);expect(inbox.cancelledSessions()).toEqual([first.sessionId]);expect(inbox.claimOffers(999999)).toEqual([]);
});
it('a late transport writer cannot overwrite the receipt of the current lease',async()=>{
 const root=dir();let now=0,finish!:(id:string)=>void;
 const write=vi.fn().mockImplementationOnce(()=>new Promise<string>(resolve=>{finish=resolve;})).mockResolvedValue('om_current');
 const first=new InternalTaskTransport(root,config,{write},()=>now),second=new InternalTaskTransport(root,config,{write},()=>now);
 const pending=first.sendEnvelope(envelope);now=120001;expect(await second.sendEnvelope(envelope)).toBe('om_current');
 finish('om_stale');await expect(pending).rejects.toThrow('lease lost');
 expect(await new InternalTaskTransport(root,config,{write},()=>now).sendEnvelope(envelope)).toBe('om_current');expect(write).toHaveBeenCalledTimes(2);
});
it('cross-parent operation guard is exercised by real outbox writes; removing it permits a duplicate operation',async()=>{
 async function scenario(removeGuard:boolean){
  const root=dir(),runtime=new InternalTaskRuntimeStore(root,'cli_main');
  const contract={taskId:'task',operationId:'same-write',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'cli_worker'};
  for(const parentTaskId of ['p1','p2']) runtime.transition({kind:'plan',parentTaskId,planRevision:1,eventId:`plan-${parentTaskId}`,tasks:[contract]});
  if(removeGuard) vi.spyOn(runtime,'claimOperation').mockImplementation(()=>{});
  const write=vi.fn(async(input:InternalTaskWireWrite)=>input.rootId ? 'om_offer' : 'om_topic');
  const outbox=new InternalTaskOutbox({appId:'cli_main',runtime,control:controlFor(root,()=>({spec:{taskId:'task'},contract})),
   transport:new InternalTaskTransport(root,config,{write}),prepareOffer:async()=>({instruction:'write'}),wake:async()=>{}});
  await outbox.tick();outbox.stop();return write.mock.calls.filter(([w])=>!!w.rootId).length;
 }
 expect(await scenario(false)).toBe(1);expect(await scenario(true)).toBe(2);
});
it('frozen payload guard is necessary across restart after accepted write loses receipt',async()=>{
 async function scenario(removeGuard:boolean){
  const root=dir();let runtime=new InternalTaskRuntimeStore(root,'cli_main');
  const contract={taskId:'task',operationId:'op',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'cli_worker'};
  runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[contract]});
  let prepares=0,offers=0;const write=vi.fn(async(input:InternalTaskWireWrite)=>{if(!input.rootId)return 'om_topic';if(++offers===1)throw new Error('lost receipt');return 'om_offer';});
  const control=controlFor(root,()=>({spec:{taskId:'task'},contract}));
  const tick=async()=>{if(removeGuard)vi.spyOn(runtime,'freezeActionPayload').mockImplementation((_p,_a,p)=>p);
   const outbox=new InternalTaskOutbox({appId:'cli_main',runtime,control,transport:new InternalTaskTransport(root,config,{write}),prepareOffer:async()=>({ref:`r${++prepares}`}),wake:async()=>{}});await outbox.tick();outbox.stop();};
  await tick();runtime=new InternalTaskRuntimeStore(root,'cli_main');await tick();
  return {prepares,offers,pending:runtime.pendingActions('parent').filter(a=>a.kind==='offer').length};
 }
 expect(await scenario(false)).toEqual({prepares:1,offers:2,pending:0});
 expect(await scenario(true)).toEqual({prepares:2,offers:1,pending:1});
});
it('cancellation while topic write is in flight cannot send its OFFER after restart',async()=>{
 const root=dir(),runtime=new InternalTaskRuntimeStore(root,'cli_main');
 const contract={taskId:'task',operationId:'op',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'cli_worker'};
 runtime.transition({kind:'plan',parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[contract]});
 let release!:(v:string)=>void;const write=vi.fn(async(input:InternalTaskWireWrite)=>input.rootId ? 'om_reply' : new Promise<string>(r=>{release=r;}));
 const outbox=new InternalTaskOutbox({appId:'cli_main',runtime,control:controlFor(root,()=>({spec:{taskId:'task'},contract})),
  transport:new InternalTaskTransport(root,config,{write}),prepareOffer:async()=>({instruction:'write'}),wake:async()=>{}});
 const pending=outbox.tick();await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 runtime.transition({kind:'cancel',parentTaskId:'parent',planRevision:1,eventId:'cancel'});release('om_topic');await pending;outbox.stop();
 expect(write.mock.calls.filter(([w])=>!!w.rootId)).toHaveLength(0);
 const restored=new InternalTaskRuntimeStore(root,'cli_main');expect(restored.pendingActions('parent').some(a=>a.kind==='offer')).toBe(false);
});
