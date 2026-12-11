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

it('late no-effect after two plan changes emits only the latest actual OFFER through capacity and operation claims',async()=>{
 const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages.find(m=>m.kind==='OFFER')!;
 for(const revision of [2,3])f.control.execute(f.caller,{action:'plan',parentTaskId,revision,tasks:[{...spec,input:{revision}}]});
 expect(f.runtime.snapshot(parentTaskId)!.tasks.task.status).toBe('failed');
 f.report(first,{outcome:'failed',sideEffect:'none',evidence:['native tool did not execute'],output:null}).accept();
 await f.outbox.tick();await f.outbox.tick();
 expect(f.messages.filter(m=>m.kind==='OFFER').map(m=>m.planRevision)).toEqual([1,3]);
 expect(f.runtime.executionFacts(parentTaskId).map(e=>e.revision)).toEqual([1,3]);
 expect(f.errors).toEqual([]);
});
it.each(['task','parent'] as const)('late no-effect release cannot undo explicit %s cancellation after amendment',async scope=>{
 const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages.find(m=>m.kind==='OFFER')!;
 f.control.execute(f.caller,{action:'plan',parentTaskId,revision:2,tasks:[{...spec,input:'amended'}]});
 f.control.execute(f.caller,{action:'cancel',parentTaskId,...(scope==='task'?{taskId:'task'}:{}),requestId:'cancel'});
 f.report(first,{outcome:'failed',sideEffect:'none',evidence:['no side effect'],output:null}).accept();
 await f.outbox.tick();
 expect(f.runtime.snapshot(parentTaskId)!.tasks.task.status).toBe('cancelled');
 expect(f.messages.filter(m=>m.kind==='OFFER').map(m=>m.planRevision)).toEqual([1]);
});
it('capacity-full amended no-effect branch waits, then resumes exactly once after independent task result',async()=>{
 const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();const first=f.messages.find(m=>m.kind==='OFFER')!;
 f.control.execute(f.caller,{action:'plan',parentTaskId,revision:2,tasks:[{...spec,input:'amended'}]});
 const independent=f.create('other',{...spec,operationKey:'independent'});
 f.report(first,{outcome:'failed',sideEffect:'none',evidence:['no operation'],output:null}).accept();
 // Execute independent parent first to exercise the reservation instead of
 // relying on directory enumeration order.
 const action=f.runtime.pendingActions(independent.parentTaskId).find(a=>a.kind==='offer')!;
 expect(f.control.capacity.acquire('main',action,f.registry.list()[0])).toBe(true);
 await f.outbox.tick();
 const independentOffer=f.messages.find(m=>m.kind==='OFFER'&&m.parentTaskId===independent.parentTaskId)!;
 expect(independentOffer).toBeTruthy();expect(f.messages.filter(m=>m.kind==='OFFER'&&m.parentTaskId===parentTaskId)).toHaveLength(1);
 f.report(independentOffer,{outcome:'completed',sideEffect:'none',evidence:['analysis result'],output:'done'}).accept();
 await f.outbox.tick();await f.outbox.tick();
 expect(f.messages.filter(m=>m.kind==='OFFER'&&m.parentTaskId===parentTaskId).map(m=>m.planRevision)).toEqual([1,2]);
});
it('transient runtime I/O failure retains pending plan and recovers with current capacity state after restart',async()=>{
 const f=fixture(),{parentTaskId}=f.create();await f.outbox.tick();
 const transition=vi.spyOn(f.runtime,'transition').mockImplementationOnce(()=>{throw new Error('simulated fsync failure');});
 expect(()=>f.control.execute(f.caller,{action:'plan',parentTaskId,revision:2,tasks:[{...spec,input:'changed'}]})).toThrow('simulated fsync failure');
 transition.mockRestore();
 const hash=(s:string)=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
 const path=join(f.dataDir,'internal-task-control-v1',hash('main'),hash(parentTaskId)+'.json');
 const pending=JSON.parse(readFileSync(path,'utf8'));expect(pending.pending.kind).toBe('plan');expect(pending.deadPending??[]).toEqual([]);
 const restored=new InternalTaskControl(f.dataDir,'main',f.registry,new InternalTaskRuntimeStore(f.dataDir,'main'));
 const status=restored.execute(f.caller,{action:'status',parentTaskId}) as any;
 expect(status.state.planRevision).toBe(2);expect(status.deadPending).toEqual([]);
 expect(JSON.parse(readFileSync(path,'utf8')).pending).toBeUndefined();
 expect(restored.capacity.loads().get('worker')).toBe(1);
 restored.execute(f.caller,{action:'cancel',parentTaskId,requestId:'cancel-after-recovery'});
 expect(f.runtime.snapshot(parentTaskId)!.phase).toBe('cancelled');
});
