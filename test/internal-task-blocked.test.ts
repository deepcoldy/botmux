import { afterEach,describe,expect,it,vi } from 'vitest';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InternalTaskBlockedRuntime } from '../src/services/internal-task-blocked-runtime.js';
import { InternalTaskWorkerInbox } from '../src/services/internal-task-transport.js';
import { waitInternalTaskBlock } from '../src/cli/internal-task-block.js';
import { recordInternalWorkerOutputException } from '../src/services/internal-task-output-policy.js';
import { reconcileInternalWorkerExecutions } from '../src/services/internal-task-worker-runtime.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'internal-block-'));dirs.push(dir);const inbox=new InternalTaskWorkerInbox(dir,'worker');
 const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,sourceAppId:'main',targetAppId:'worker',taskId:'task',parentTaskId:'parent',planRevision:1,attempt:1,seq:1,executionChatId:'internal',executionRootId:'root',payload:{}};
 inbox.acceptControl(offer,'a'.repeat(64));const claim=inbox.claimOffers()[0];inbox.completeStart(claim);
 const executor={appId:'worker',sessionId:claim.sessionId,turnId:'offer',workerGeneration:1};let ready=false,live=true;
 const options={dataDir:dir,appId:'worker',inbox,authority:()=>({schema:'botmux.internal-task-authority.v1',status:'verified'} as any),current:()=>live,probe:vi.fn(async()=>ready?'ready' as const:'pending' as const)};
 const runtime=new InternalTaskBlockedRuntime(options),request={kind:'authentication' as const,provider:'lark-cli' as const,scopes:['doc:read']};
 return{dir,inbox,executor,options,runtime,request,offer,setReady:(v=true)=>ready=v,setLive:(v:boolean)=>live=v};
}
describe('non-terminal internal authorization checkpoint',()=>{
 it('persists one BLOCKED, resumes the same executor without task RESULT/retry, and survives daemon reconstruction',async()=>{
  const f=fixture();const begin=await f.runtime.handle(f.executor,{action:'begin',request:f.request});
  expect(begin.status).toBe('pending');expect((await f.runtime.handle(f.executor,{action:'begin',request:f.request})).id).toBe(begin.id);
  expect(f.inbox.pendingReports().filter(e=>e.kind==='BLOCKED')).toHaveLength(1);
  f.setReady();const restarted=new InternalTaskBlockedRuntime(f.options);
  expect(await restarted.handle(f.executor,{action:'check',id:begin.id})).toEqual({id:begin.id,status:'ready'});
  expect(f.inbox.pendingReports().map(e=>e.kind)).toEqual(['BLOCKED','RESUMED']);
  expect(restarted.store.read(begin.id)?.executor).toEqual(f.executor);
 });
 it('only existing provider readiness releases the exact checkpoint; new worker/turn cannot consume it',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});f.setReady();
  await expect(f.runtime.handle({...f.executor,workerGeneration:2},{action:'check',id:b.id})).rejects.toThrow(/executor_changed/);
  f.setLive(false);expect((await f.runtime.handle(f.executor,{action:'check',id:b.id})).status).toBe('needs_recovery');
  expect(f.inbox.pendingReports().some(e=>e.kind==='RESUMED')).toBe(false);
 });
 it('cancellation wins over late authorization and cannot be undone by a ready probe',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});f.setReady();
  f.inbox.acceptControl({...f.offer,kind:'CANCEL',eventId:'cancel',seq:2},'b'.repeat(64));
  expect((await f.runtime.handle(f.executor,{action:'check',id:b.id})).status).toBe('cancelled');
  expect(f.inbox.pendingReports().some(e=>e.kind==='RESUMED')).toBe(false);
 });
 it('scope probes do not create blocks; already authorized requests do not wake the parent',async()=>{
  const f=fixture();expect((await f.runtime.handle(f.executor,{action:'probe',request:f.request})).status).toBe('pending');
  expect(f.inbox.pendingReports()).toEqual([]);f.setReady();expect((await f.runtime.handle(f.executor,{action:'begin',request:f.request})).status).toBe('ready');expect(f.runtime.store.list()).toEqual([]);
 });
 it('authorization revoked after consumption requires a fresh block identity rather than resurrecting a resumed one',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});f.setReady();await f.runtime.handle(f.executor,{action:'check',id:b.id});
  f.setReady(false);const next=await f.runtime.handle(f.executor,{action:'begin',request:f.request});expect(next.id).not.toBe(b.id);expect(next.status).toBe('pending');
 });
 it('live child waiting for auth is not failed by terminal/final recovery; dead worker remains uncertain',async()=>{
  const f=fixture();await f.runtime.handle(f.executor,{action:'begin',request:f.request});
  recordInternalWorkerOutputException(f.dir,'worker',{sessionId:f.executor.sessionId},'offer','unstructured','Please authorize');
  reconcileInternalWorkerExecutions(f.inbox,()=>({live:true,terminal:true}),Date.now(),f.runtime.store);
  expect(f.inbox.pendingReports().some(e=>e.kind==='RESULT')).toBe(false);
  reconcileInternalWorkerExecutions(f.inbox,()=>({live:false,terminal:true}),Date.now(),f.runtime.store);
  expect(f.inbox.pendingReports().filter(e=>e.kind==='RESULT')).toHaveLength(1);
 });
 it('CLI wait uses only begin/check program polling and never resubmits the task prompt',async()=>{
  const f=fixture();let now=0;const bodies:any[]=[];
  const fetcher=vi.fn(async(_url:unknown,init:any)=>{const body=JSON.parse(init.body);bodies.push(body);return new Response(JSON.stringify({ok:true,...await f.runtime.handle(f.executor,body.command)}));});
  const result=await waitInternalTaskBlock({action:'begin',request:f.request},{context:()=>({sessionId:f.executor.sessionId,larkAppId:'worker',ipcPort:1234}),fetch:fetcher as any,now:()=>now,sleep:async ms=>{now+=ms;if(now>=4000)f.setReady();},maxWaitMs:10000});
  expect(result.status).toBe('ready');expect(bodies.map(b=>b.command.action)).toEqual(['begin','check','check']);
  expect(bodies.every(b=>Object.keys(b).sort().join(',')==='command,sessionId')).toBe(true);
 });
 it('cancellation during provider readiness lookup wins at the release edge',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});
  f.options.probe.mockImplementation(async()=>{f.inbox.acceptControl({...f.offer,kind:'CANCEL',eventId:'racing-cancel',seq:2},'b'.repeat(64));return'ready';});
  expect((await f.runtime.handle(f.executor,{action:'check',id:b.id})).status).toBe('cancelled');
  expect(f.inbox.pendingReports().some(e=>e.kind==='RESUMED')).toBe(false);
 });
 it('concurrent polls consume one durable checkpoint and emit one logical RESUMED event',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});f.setReady();
  await Promise.all([f.runtime.handle(f.executor,{action:'check',id:b.id}),f.runtime.handle(f.executor,{action:'check',id:b.id})]);
  expect(f.inbox.pendingReports().filter(e=>e.kind==='RESUMED')).toHaveLength(1);
 });

});

describe('terminal checkpoint native continuation',()=>{
 it('wait scans are model-free; ready admits once, preserving the same task and attempt',async()=>{
  const f=fixture();let resumed=0;
  const runtime=new InternalTaskBlockedRuntime({...f.options,terminal:()=>true,continueTerminal:async r=>{
   if(runtime.store.claimContinuation(r.id,r.executor,`next-${r.id}`)){resumed++;runtime.store.finishContinuation(r.id,'submitted');}
  }});
  const b=await runtime.handle(f.executor,{action:'begin',request:f.request});
  for(let i=0;i<100;i++)await runtime.tick();expect(resumed).toBe(0);
  f.setReady();await runtime.tick();await runtime.tick();expect(resumed).toBe(1);
  expect(runtime.store.read(b.id)).toMatchObject({phase:'consumed',attempt:1,continuation:{phase:'submitted'}});
  expect(runtime.store.continuationFor(f.executor.sessionId,`next-${b.id}`)?.id).toBe(b.id);
 });
 it('reservation and dispatch uncertainty survive restart and cannot replay native input',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});f.runtime.store.transition(b.id,'ready');
  expect(f.runtime.store.claimContinuation(b.id,f.executor,'next')).toBe(true);
  const restarted=new InternalTaskBlockedRuntime(f.options);
  expect(restarted.store.claimContinuation(b.id,f.executor,'next')).toBe(false);
  restarted.store.finishContinuation(b.id,'dispatch_unknown');
  expect(restarted.store.claimContinuation(b.id,f.executor,'other')).toBe(false);
  expect(restarted.store.read(b.id)?.continuation?.phase).toBe('dispatch_unknown');
 });
 it('wrong executor and pending/cancelled checkpoint cannot claim a continuation',async()=>{
  const f=fixture(),b=await f.runtime.handle(f.executor,{action:'begin',request:f.request});
  expect(f.runtime.store.claimContinuation(b.id,f.executor,'next')).toBe(false);
  f.runtime.store.transition(b.id,'ready');expect(f.runtime.store.claimContinuation(b.id,{...f.executor,workerGeneration:2},'next')).toBe(false);
  f.runtime.store.transition(b.id,'cancelled');expect(f.runtime.store.claimContinuation(b.id,f.executor,'next')).toBe(false);
 });
 it.each(['approved','denied'] as const)('remote workers consume only the parent-attested business %s without original credentials',async(outcome)=>{
  const f=fixture();f.options.authority=()=>({schema:'botmux.internal-task-authority.v1',status:'independent_remote'} as any);
  const request={kind:'confirmation' as const,question:'Proceed with this operation?'};
  const b=await f.runtime.handle(f.executor,{action:'begin',request});expect(b.status).toBe('pending');
  const message={...f.offer,kind:'CONFIRMATION' as const,eventId:'confirmation',seq:5,payload:{blockId:b.id,outcome}};
  expect(f.inbox.acceptControl(message,'b'.repeat(64))).toBe('processed');
  const result=await f.runtime.handle(f.executor,{action:'check',id:b.id});expect(result.status).toBe(outcome==='approved'?'ready':'cancelled');
  expect(f.options.probe).not.toHaveBeenCalled();
  expect(f.inbox.pendingReports().some(e=>e.kind==='RESUMED')).toBe(outcome==='approved');
  await expect(f.runtime.handle(f.executor,{action:'begin',request:f.request})).rejects.toThrow(/authority_unverified/);
 });

});
