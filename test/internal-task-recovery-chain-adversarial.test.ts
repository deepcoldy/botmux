import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InternalTaskControl, readInternalTaskRecoveryContext, type InternalTaskSpec } from '../src/core/internal-task-control.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalAgentRegistry } from '../src/services/internal-agent-registry.js';
import { InternalTaskOutbox } from '../src/services/internal-task-outbox.js';
import { InternalTaskTransport } from '../src/services/internal-task-transport.js';
import { INTERNAL_TASK_PREFIX, internalTaskFingerprint, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
const spec:InternalTaskSpec={taskId:'task',dependencies:[],requirement:{domains:['code'],tools:[],skills:[],taskType:'code',originalUserAuth:false},instruction:'produce patch but do not commit',input:{original:'full request',attachment:'file-ref'},acceptance:['patch and evidence'],operationKey:'repo:change'};
function fixture(failTopic=false){
 const dataDir=mkdtempSync(join(tmpdir(),'internal-recovery-chain-'));dirs.push(dataDir);
 const registry=new InternalAgentRegistry([{appId:'worker',name:'worker',hostId:'host',enabled:true,domains:['code'],responsibilities:'code',models:['model'],tools:[],skills:[],taskTypes:['code'],inputContract:'text',outputContract:'text',originalUserAuth:true}],{hostId:'host',isLocalApp:()=>true});
 for(const agent of registry.list())registry.observe(agent.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime=new InternalTaskRuntimeStore(dataDir,'main'),control=new InternalTaskControl(dataDir,'main',registry,runtime);
 const caller={appId:'main',sessionId:'session',turnId:'om_original',userOpenId:'ou_original',chatId:'oc_user',rootId:'om_user',messageId:'om_original',requestContext:'original user request with attachment'};
 const create=(turnId='om_original',task=spec)=>control.execute({...caller,turnId,messageId:turnId},{action:'plan',revision:1,tasks:[task]}) as {parentTaskId:string};
 const messages:InternalTaskEnvelope[]=[];let n=0;const errors:unknown[]=[];const wake=vi.fn(async()=>{});
 const transport=new InternalTaskTransport(dataDir,{appId:'main',fixedChatId:'oc_internal',peers:[{appId:'worker',openId:'ou_worker'}]},
  {write:async w=>{if(failTopic&&!w.rootId)throw new Error('topic permission denied');if(w.rootId){const at=w.content.indexOf(INTERNAL_TASK_PREFIX);messages.push(JSON.parse(w.content.slice(at+INTERNAL_TASK_PREFIX.length)));}return `om_${++n}`;}});
 const outbox=new InternalTaskOutbox({appId:'main',control,runtime,transport,prepareOffer:async task=>({spec:task!.spec,contract:task!.contract}),wake,onError:(_p,e)=>errors.push(e)});
 const report=(offer:InternalTaskEnvelope,payload:Record<string,unknown>,kind:'RESULT'|'PROGRESS'='RESULT',seq=10)=>{
  const r:InternalTaskEnvelope={...offer,eventId:`report-${offer.parentTaskId}-${offer.taskId}-${offer.attempt}-${seq}`,kind,sourceAppId:'worker',targetAppId:'main',seq,payload};
  return {r,accept:()=>runtime.acceptReport(r,internalTaskFingerprint(r))};
 };
 return{dataDir,registry,runtime,control,caller,create,outbox,messages,errors,wake,report};
}
describe('independent durable recovery chain attacks',()=>{
 it('real no-effect RESULT facts permit a fresh attempt through operation claim and wire OFFER, while another parent cannot steal it',async()=>{
  const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages.find(m=>m.kind==='OFFER')!;
  expect(f.report(first,{outcome:'failed',sideEffect:'none',evidence:['tool rejected before write'],output:{blocked:'login'}}).accept()).toBe('processed');
  expect(f.runtime.executionFacts(parentTaskId)[0].facts).toHaveLength(1);
  const retry={action:'retry',parentTaskId,taskId:'task',attempt:1,requestId:'retry-one'};
  f.control.execute(f.caller,retry);await f.outbox.tick();f.outbox.stop();
  expect(f.messages.filter(m=>m.kind==='OFFER').map(m=>m.attempt)).toEqual([1,2]);
  const restoredControl=new InternalTaskControl(f.dataDir,'main',f.registry,new InternalTaskRuntimeStore(f.dataDir,'main'));
  expect((restoredControl.execute(f.caller,retry) as any).replay).toBe(true);
  const other=f.create('om_other');await f.outbox.tick();f.outbox.stop();
  expect(f.messages.filter(m=>m.kind==='OFFER'&&m.parentTaskId===other.parentTaskId)).toHaveLength(0);
  expect(f.errors.some(e=>String(e).includes('operation_reconciliation_required'))).toBe(true);
 });
 it('an old conflicting result after retry cancels the current attempt instead of authorizing a third write',async()=>{
  const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages[0];
  f.report(first,{outcome:'failed',sideEffect:'none',evidence:['rejected'],output:null}).accept();
  f.control.execute(f.caller,{action:'retry',parentTaskId,taskId:'task',attempt:1,requestId:'retry'});await f.outbox.tick();
  f.report(first,{outcome:'completed',sideEffect:'confirmed',evidence:['write receipt'],output:'already wrote'},'RESULT',20).accept();
  await f.outbox.tick();f.outbox.stop();expect(f.messages.some(m=>m.kind==='CANCEL'&&m.attempt===2)).toBe(true);
  expect(()=>f.control.execute(f.caller,{action:'retry',parentTaskId,taskId:'task',attempt:2,requestId:'unsafe'})).toThrow('verified_no_effect');
 });
 it('program outbox watchdog ignores duplicate/lower sequence progress and expires lost liveness without retrying writes',async()=>{
  let now=1000;vi.spyOn(Date,'now').mockImplementation(()=>now);
  const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const offer=f.messages[0];
  f.control.execute(f.caller,{action:'park',parentTaskId});f.runtime.transition({kind:'park',parentTaskId,planRevision:1,eventId:'host-park'});
  now=2000;const progress=f.report(offer,{text:'running'},'PROGRESS',10);progress.accept();
  now=290000;expect(progress.accept()).toBe('duplicate');
  const old=f.report(offer,{text:'old'},'PROGRESS',2);old.accept();
  now=302001;await f.outbox.tick();f.outbox.stop();
  expect(f.runtime.snapshot(parentTaskId)?.tasks.task.result?.sideEffect).toBe('unknown');
  expect(f.messages.some(m=>m.kind==='CANCEL')).toBe(true);expect(f.wake).toHaveBeenCalledTimes(1);
  await f.outbox.tick();f.outbox.stop();expect(f.wake).toHaveBeenCalledTimes(1);
  expect(f.messages.filter(m=>m.kind==='OFFER')).toHaveLength(1);
 });
 it('isolates a corrupt parent during watchdog so another parent still dispatches',async()=>{
  const f=fixture(),bad=f.create(),good=f.create('om_other',{...spec,operationKey:'other-resource'});
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const path=join(f.dataDir,'internal-task-runtime-v1',hash('main'),`${hash(bad.parentTaskId)}.json`);
  const document=JSON.parse(readFileSync(path,'utf8'));document.executions=null;writeFileSync(path,JSON.stringify(document));
  await expect(f.outbox.tick()).resolves.toBeUndefined();f.outbox.stop();
  expect(f.messages.some(m=>m.kind==='OFFER'&&m.parentTaskId===good.parentTaskId)).toBe(true);
  expect(f.errors).toHaveLength(1);
 });
 it('accept-result cannot resurrect a task explicitly cancelled by its requester, even with a late successful fact',async()=>{
  const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const offer=f.messages[0];
  f.control.execute(f.caller,{action:'cancel',parentTaskId,taskId:'task',requestId:'cancel-task'});
  f.report(offer,{outcome:'completed',sideEffect:'confirmed',evidence:['late platform receipt'],output:{written:true}}).accept();
  const fact=f.runtime.executionFacts(parentTaskId)[0].facts.find(x=>x.outcome==='completed')!;
  expect(()=>f.control.execute(f.caller,{action:'accept-result',parentTaskId,taskId:'task',expectedVersion:f.runtime.snapshot(parentTaskId)!.version,
   factDigest:fact.digest,evidence:['receipt checked'],requestId:'accept-after-cancel'})).toThrow();
  f.outbox.stop();
 });
 it('accept-result cannot accept the previous attempt when a new attempt is active',async()=>{
  const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages[0];
  f.report(first,{outcome:'failed',sideEffect:'none',evidence:['not started'],output:null}).accept();
  f.control.execute(f.caller,{action:'retry',parentTaskId,taskId:'task',attempt:1,requestId:'retry'});await f.outbox.tick();
  f.report(first,{outcome:'completed',sideEffect:'confirmed',evidence:['late receipt'],output:'old'},'RESULT',20).accept();
  const fact=f.runtime.executionFacts(parentTaskId)[0].facts.find(x=>x.outcome==='completed')!;
  expect(()=>f.runtime.resolveCompletedFact(parentTaskId,'task',f.runtime.snapshot(parentTaskId)!.version,fact.digest,['checked'],'old-attempt')).toThrow('no reusable successful fact');
  f.outbox.stop();
 });
 it('cannot accept a dependent fact after its dependency was resolved to a different output',async()=>{
  const f=fixture();const a={...spec,taskId:'a',operationKey:'analyze-a'},b={...spec,taskId:'b',dependencies:['a'],operationKey:'write-b'};
  const {parentTaskId}=f.control.execute(f.caller,{action:'plan',revision:1,tasks:[a,b]}) as {parentTaskId:string};
  await f.outbox.tick();const offerA=f.messages.find(m=>m.kind==='OFFER'&&m.taskId==='a')!;
  f.report(offerA,{outcome:'completed',sideEffect:'none',evidence:['analysis one'],output:'one'}).accept();await f.outbox.tick();
  const offerB=f.messages.find(m=>m.kind==='OFFER'&&m.taskId==='b')!;
  f.report(offerB,{outcome:'completed',sideEffect:'confirmed',evidence:['write receipt'],output:'based on one'}).accept();
  f.report(offerA,{outcome:'completed',sideEffect:'none',evidence:['analysis corrected'],output:'two'},'RESULT',20).accept();
  const facts=f.runtime.executionFacts(parentTaskId), corrected=facts.find(e=>e.taskId==='a')!.facts.find(x=>x.result.output==='two')!;
  f.runtime.resolveCompletedFact(parentTaskId,'a',f.runtime.snapshot(parentTaskId)!.version,corrected.digest,['checked correction'],'resolve-a');
  const old=facts.find(e=>e.taskId==='b')!.facts[0];
  expect(()=>f.runtime.resolveCompletedFact(parentTaskId,'b',f.runtime.snapshot(parentTaskId)!.version,old.digest,['checked old write'],'resolve-b')).toThrow('no reusable successful fact');
  f.outbox.stop();
 });
 it('topic creation failure eventually wakes the parked parent instead of waiting forever before OFFER',async()=>{
  let now=1000;vi.spyOn(Date,'now').mockImplementation(()=>now);
  const f=fixture(true),{parentTaskId}=f.create();
  f.runtime.transition({kind:'park',parentTaskId,planRevision:1,eventId:'park-before-dispatch'});
  await f.outbox.tick();expect(f.messages).toHaveLength(0);
  now=302001;await f.outbox.tick();f.outbox.stop();
  expect(f.runtime.snapshot(parentTaskId)?.tasks.task.result?.sideEffect).toBe('unknown');
  expect(f.wake).toHaveBeenCalledTimes(1);expect(f.messages).toHaveLength(0);
 });
 it('cross-parent operation conflict becomes a review event instead of a forever-pending OFFER',async()=>{
  const f=fixture(),first=f.create();await f.outbox.tick();
  const second=f.create('om_second');f.runtime.transition({kind:'park',parentTaskId:second.parentTaskId,planRevision:1,eventId:'park-second'});
  await f.outbox.tick();await f.outbox.tick();f.outbox.stop();
  expect(f.runtime.snapshot(second.parentTaskId)?.tasks.task.result?.sideEffect).toBe('unknown');
  expect(f.wake).toHaveBeenCalledTimes(1);
  expect(f.messages.filter(m=>m.kind==='OFFER').map(m=>m.parentTaskId)).toEqual([first.parentTaskId]);
 });
 it('restart recovery returns frozen original instructions, inputs and acceptance rather than current caller text',()=>{
  const f=fixture(),{parentTaskId}=f.create();
  const context=readInternalTaskRecoveryContext(f.dataDir,'main',parentTaskId);
  expect(context).toMatchObject({originalRequest:f.caller.requestContext,plan:{revision:1,tasks:[spec]}});
  expect(()=>readInternalTaskRecoveryContext(f.dataDir,'worker',parentTaskId)).toThrow();
 });
});
