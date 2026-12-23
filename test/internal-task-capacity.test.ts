import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {InternalAgentRegistry,type InternalAgentProfile} from '../src/services/internal-agent-registry.js';
import {InternalTaskControl,type InternalTaskCaller,type InternalTaskSpec} from '../src/core/internal-task-control.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {InternalTaskOutbox} from '../src/services/internal-task-outbox.js';
import {InternalTaskTransport} from '../src/services/internal-task-transport.js';
const dirs:string[]=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const caller:InternalTaskCaller={appId:'main',sessionId:'s',turnId:'t',userOpenId:'u',chatId:'c',rootId:'r',messageId:'m'};
const profile:InternalAgentProfile={appId:'a',name:'a',hostId:'remote',enabled:true,domains:[],responsibilities:'analyze',models:['m'],tools:[],skills:[],taskTypes:['analysis'],inputContract:'text',outputContract:'result',originalUserAuth:false,capacity:1};
const spec=(taskId:string):InternalTaskSpec=>({taskId,dependencies:[],requirement:{domains:[],tools:[],skills:[],taskType:'analysis',originalUserAuth:false},instruction:'analyze',input:taskId,acceptance:['evidence'],operationKey:taskId});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'capacity-'));dirs.push(dir);
 const registry=new InternalAgentRegistry([profile,{...profile,appId:'b'}],{hostId:'source',isLocalApp:()=>false});
 const now=Date.now()-1;for(const a of ['a','b'])registry.observe(a,{observedAt:now,expiresAt:now+3600_000,online:true,running:0,capacity:1});
 const runtime=new InternalTaskRuntimeStore(dir,'main'),control=new InternalTaskControl(dir,'main',registry,runtime);
 let seq=0;const transport=new InternalTaskTransport(dir,{appId:'main',fixedChatId:'internal',peers:[{appId:'a',openId:'ou_a'},{appId:'b',openId:'ou_b'}]}, {write:async()=>`msg${++seq}`});
 const send=vi.spyOn(transport,'sendEnvelope');const wake=vi.fn();
 const makeOutbox=()=>new InternalTaskOutbox({appId:'main',runtime,control,transport,prepareOffer:async()=>({}),wake});
 const finish=(parent:string,taskId:string,sideEffect:'none'|'unknown'='none')=>{
  const task=runtime.snapshot(parent)!.tasks[taskId],e=runtime.executionFacts(parent).find(e=>e.taskId===taskId&&e.revision===task.executionRevision)!;
  runtime.acceptReport({version:1,eventId:`done${++seq}`,kind:'RESULT',taskId,parentTaskId:parent,attempt:task.attempt,planRevision:task.executionRevision,seq:3,sourceAppId:task.producerId,targetAppId:'main',executionChatId:e.route!.chatId,executionRootId:e.route!.rootId,payload:{outcome:sideEffect==='none'?'completed':'failed',sideEffect,evidence:['verified'],output:taskId}},'a'.repeat(64));
 };
 return {dir,registry,runtime,control,send,makeOutbox,finish,wake};
}
it('five ready tasks reserve two slots, balance two bots and durably queue three; results advance program-only',async()=>{
 const f=fixture(),r=f.control.execute(caller,{action:'plan',revision:1,tasks:['1','2','3','4','5'].map(spec)}) as any;
 expect(Object.values(r.state.tasks).map((t:any)=>t.producerId)).toEqual(['a','b','a','b','a']);
 const out=f.makeOutbox();await out.tick();expect(f.send.mock.calls.map(c=>c[0].targetAppId)).toEqual(['a','b']);
 expect(f.runtime.executionFacts(r.parentTaskId).filter(e=>e.dispatchStartedAt!==undefined)).toHaveLength(2);
 // Reconstruct coordinator and outbox against persisted reservation ledger.
 const restored=new InternalTaskControl(f.dir,'main',f.registry,new InternalTaskRuntimeStore(f.dir,'main'));
 expect(restored.capacity.loads().get('a')).toBe(3);
 await f.makeOutbox().tick();expect(f.send).toHaveBeenCalledTimes(2);
 f.finish(r.parentTaskId,'1');await out.tick();expect(f.send).toHaveBeenCalledTimes(3);
 f.finish(r.parentTaskId,'2');await out.tick();expect(f.send).toHaveBeenCalledTimes(4);
 f.finish(r.parentTaskId,'3');await out.tick();expect(f.send).toHaveBeenCalledTimes(5);
 expect(f.wake).not.toHaveBeenCalled();
});
it('independent parents share reservations and planned load instead of all targeting first bot',async()=>{
 const f=fixture();const plan=(id:string)=>f.control.execute({...caller,turnId:id},{action:'plan',revision:1,tasks:[spec(id)]}) as any;
 const first=plan('1'),second=plan('2'),third=plan('3');expect([first,second,third].map(p=>Object.values(p.state.tasks).map((t:any)=>t.producerId)[0])).toEqual(['a','b','a']);
 await f.makeOutbox().tick();expect(f.send).toHaveBeenCalledTimes(2);
 f.finish(first.parentTaskId,'1');await f.makeOutbox().tick();expect(f.send).toHaveBeenCalledTimes(3);
});
it('pinned executor stays pinned, dependencies reserve only on readiness, unknown attempt cannot free slot',async()=>{
 const f=fixture();const plan=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'},{...spec('2'),agentAppId:'a'},{...spec('3'),dependencies:['1'],agentAppId:'b'}]}) as any;
 await f.makeOutbox().tick();expect(f.send).toHaveBeenCalledTimes(1);
 f.finish(plan.parentTaskId,'1','unknown');await f.makeOutbox().tick();expect(f.send).toHaveBeenCalledTimes(1);
 expect(f.runtime.executionFacts(plan.parentTaskId).find(e=>e.taskId==='2')!.dispatchStartedAt).toBeUndefined();
});
it('cancelling unsent queued task frees queue weight, cancelling attempted unknown work never frees slot',async()=>{
 const f=fixture(),r=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'},{...spec('2'),agentAppId:'a'}]}) as any;
 await f.makeOutbox().tick();f.control.execute(caller,{action:'cancel',parentTaskId:r.parentTaskId,taskId:'2',requestId:'cancel2'});
 expect(f.control.capacity.loads().get('a')).toBe(1);
 f.control.execute(caller,{action:'cancel',parentTaskId:r.parentTaskId,taskId:'1',requestId:'cancel1'});
 expect(f.control.capacity.loads().get('a')).toBe(1);
});
it('busy compatible agent can queue but unavailable presence cannot issue offer',async()=>{
 const f=fixture(),now=Date.now()+1; // registry clock rejects future observations
 f.registry.observe('a',{observedAt:Date.now(),expiresAt:now+3600_000,online:true,running:1,capacity:1});
 const r=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'}]}) as any;
 await f.makeOutbox().tick();expect(f.send).not.toHaveBeenCalled();expect(f.runtime.executionFacts(r.parentTaskId)[0].dispatchStartedAt).toBeUndefined();
});
it('host STOPPED frees scheduling slot after cancellation without changing unknown business effects',async()=>{
 const f=fixture(),r=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'},{...spec('2'),agentAppId:'a'}]}) as any;
 await f.makeOutbox().tick();f.finish(r.parentTaskId,'1','unknown');
 const before=f.runtime.snapshot(r.parentTaskId),route=f.runtime.executionFacts(r.parentTaskId)[0].route!;
 const stopped={version:1 as const,eventId:'host-stopped',kind:'STOPPED' as const,taskId:'1',parentTaskId:r.parentTaskId,attempt:1,planRevision:1,seq:10,sourceAppId:'a',targetAppId:'main',executionChatId:route.chatId,executionRootId:route.rootId,payload:{reason:'native_terminal',workerGeneration:1,turnId:'turn'}};
 expect(f.runtime.acceptReport({...stopped,executionRootId:'wrong'},'b'.repeat(64))).toBe('rejected');
 expect(f.runtime.acceptReport({...stopped,payload:{...stopped.payload,proof:'model-claimed'}},'b'.repeat(64))).toBe('rejected');
 expect(f.runtime.acceptReport(stopped,'b'.repeat(64))).toBe('processed');
 expect(f.runtime.acceptReport(stopped,'b'.repeat(64))).toBe('duplicate');
 expect(f.runtime.snapshot(r.parentTaskId)).toEqual(before);
 await f.makeOutbox().tick();expect(f.send.mock.calls.filter(c=>c[0].kind==='OFFER')).toHaveLength(2);
 expect(f.runtime.executionFacts(r.parentTaskId)[0].facts[0].result.sideEffect).toBe('unknown');
});
it('lost OFFER receipt and watchdog timeout never release or reassign capacity after restart',async()=>{
 const f=fixture(),r=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'},{...spec('2'),agentAppId:'a'}]}) as any;
 f.send.mockRejectedValueOnce(new Error('wire receipt lost'));await f.makeOutbox().tick();
 const execution=f.runtime.executionFacts(r.parentTaskId)[0];expect(execution.attemptedAt).toBeDefined();
 f.runtime.expireExecutions(r.parentTaskId,Date.now()+3600_000);
 await f.makeOutbox().tick();expect(f.send.mock.calls.filter(c=>c[0].kind==='OFFER')).toHaveLength(1);
 expect(f.control.capacity.loads().get('a')).toBe(2);
});
it('different source applications on the same host share the durable admission lock',async()=>{
 const f=fixture(),first=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'}]}) as any;
 const runtime2=new InternalTaskRuntimeStore(f.dir,'main2'),control2=new InternalTaskControl(f.dir,'main2',f.registry,runtime2);
 const second=control2.execute({...caller,appId:'main2'},{action:'plan',revision:1,tasks:[{...spec('2'),agentAppId:'a'}]}) as any;
 const action1=f.runtime.pendingActions(first.parentTaskId)[0],action2=runtime2.pendingActions(second.parentTaskId)[0],agent=f.registry.list().find(a=>a.appId==='a')!;
 expect(f.control.capacity.acquire('main',action1,agent)).toBe(true);
 expect(control2.capacity.acquire('main2',action2,agent)).toBe(false);
 expect(new InternalTaskControl(f.dir,'main2',f.registry,runtime2).capacity.acquire('main2',action2,agent)).toBe(false);
});
it('capacity wait is event-driven: 30 seconds produces no admission polls, result wakes queued work immediately',async()=>{
 vi.useFakeTimers();const f=fixture(),r=f.control.execute(caller,{action:'plan',revision:1,tasks:['1','2','3'].map(spec)}) as any;
 const out=f.makeOutbox(),acquire=vi.spyOn(f.control.capacity,'acquire');
 try{
  out.start();await vi.advanceTimersByTimeAsync(5);expect(f.send).toHaveBeenCalledTimes(2);
  acquire.mockClear();await vi.advanceTimersByTimeAsync(30_000);expect(acquire).not.toHaveBeenCalled();
  f.finish(r.parentTaskId,'1');await vi.advanceTimersByTimeAsync(5);expect(f.send).toHaveBeenCalledTimes(3);
  expect(f.wake).not.toHaveBeenCalled();
 }finally{out.stop();vi.useRealTimers();}
});

it('corrupt dispatched parent retains its slot without blocking a healthy independent bot',async()=>{
 const f=fixture(),bad=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec('1'),agentAppId:'a'}]}) as any;
 await f.makeOutbox().tick();
 const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
 const path=join(f.dir,'internal-task-runtime-v1',hash('main'),hash(bad.parentTaskId)+'.json');
 const doc=JSON.parse(readFileSync(path,'utf8'));doc.executions=null;writeFileSync(path,JSON.stringify(doc));
 f.control.execute({...caller,turnId:'second'},{action:'plan',revision:1,tasks:[{...spec('2'),agentAppId:'b'}]});
 f.control.execute({...caller,turnId:'third'},{action:'plan',revision:1,tasks:[{...spec('3'),agentAppId:'a'}]});
 await f.makeOutbox().tick();expect(f.send.mock.calls.filter(c=>c[0].kind==='OFFER').map(c=>c[0].targetAppId)).toEqual(['a','b']);
 expect(f.control.capacity.loads().get('a')).toBe(2);
});
