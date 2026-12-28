import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {atomicWriteFileSync} from '../utils/atomic-write.js';
import {withFileLockSync} from '../utils/file-lock.js';
import {InternalTaskRuntimeStore} from '../core/internal-task-runtime-store.js';
import type {InternalAction} from '../core/internal-task-state.js';
import type {InternalAgentView} from './internal-agent-registry.js';
interface Slot {appId:string;parent:string;task:string;revision:number;attempt:number;agent:string;reserved:boolean}
const key=(s:Slot)=>JSON.stringify([s.appId,s.parent,s.task,s.revision,s.attempt]);
/** Source-host admission, shared by every parent/application on this host.
 * Reservations have no TTL: a missing reply cannot prove a worker stopped.
 * Worker-side admission remains the final guard across different source hosts. */
type RuntimeView={unreadable?:boolean;state:ReturnType<InternalTaskRuntimeStore['snapshot']>;facts:ReturnType<InternalTaskRuntimeStore['executionFacts']>};
export class InternalTaskCapacity {
  private static readonly listeners=new Map<string,Set<()=>void>>();
  private readonly path:string;
  readonly planningPath:string;
  constructor(private readonly dataDir:string,hostId:string){
    const dir=join(dataDir,'internal-task-capacity-v1');mkdirSync(dir,{recursive:true,mode:0o700});
    this.path=join(dir,createHash('sha256').update(hostId).digest('hex')+'.json');this.planningPath=this.path+'.planning';
  }
  onReady(listener:()=>void):()=>void{const listeners=InternalTaskCapacity.listeners.get(this.path)??new Set<()=>void>();listeners.add(listener);InternalTaskCapacity.listeners.set(this.path,listeners);return()=>{listeners.delete(listener);if(!listeners.size)InternalTaskCapacity.listeners.delete(this.path);};}
  signal():void{for(const listener of InternalTaskCapacity.listeners.get(this.path)??[]){try{listener();}catch{/* durable fallback scan */}}}
  private transact<T>(fn:(slots:Slot[],view:(slot:Slot)=>RuntimeView)=>T):T{return withFileLockSync(this.path,()=>{
    const doc=existsSync(this.path)?JSON.parse(readFileSync(this.path,'utf8')):{format:1,slots:[]};
    if(doc.format!==1||!Array.isArray(doc.slots))throw new Error('corrupt_internal_capacity');
    const original=JSON.stringify(doc.slots);
    const stores=new Map<string,InternalTaskRuntimeStore>(),views=new Map<string,RuntimeView>();
    const view=(slot:Slot):RuntimeView=>{const key=JSON.stringify([slot.appId,slot.parent]);let value=views.get(key);if(value)return value;
      try{
        let runtime=stores.get(slot.appId);if(!runtime){runtime=new InternalTaskRuntimeStore(this.dataDir,slot.appId);stores.set(slot.appId,runtime);}
        value={state:runtime.snapshot(slot.parent),facts:runtime.executionFacts(slot.parent)};
        if(!value.state||value.facts.some(e=>!e||!Array.isArray(e.facts)||e.facts.some(f=>!f?.result||typeof f.digest!=='string')))throw new Error('unreadable capacity parent');
      }catch{value={unreadable:true,state:undefined,facts:[]};}
      views.set(key,value);return value;
    };
    const slots:Slot[]=doc.slots.filter((slot:Slot)=>{
      const {state,facts,unreadable}=view(slot);
      if(unreadable)return true; // Preserve that parent's unknown slots; isolate healthy parents.
      const execution=facts.find(e=>e.taskId===slot.task&&e.revision===slot.revision&&e.attempt===slot.attempt);
      if(execution?.stoppedAt!==undefined)return false;
      // Verified results free scheduling capacity, but never the business write
      // barrier. Unknown/conflicting effects retain their reservation for review.
      if(execution?.facts.length)return execution.facts.some(f=>f.result.sideEffect==='unknown')||new Set(execution.facts.map(f=>f.digest)).size>1;
      const task=state?.tasks[slot.task];
      const current=task&&task.executionRevision===slot.revision&&task.attempt===slot.attempt&&['pending','offered','running'].includes(task.status);
      if(current)return true;
      // Cancellation/revision may discard an unsent intent; an attempted send
      // with no terminal proof remains fenced even if its parent is cancelled.
      return slot.reserved&&(!execution||execution.attemptedAt!==undefined||execution.offeredAt!==undefined);
    });
    const result=fn(slots,view);if(JSON.stringify(slots)!==original)atomicWriteFileSync(this.path,JSON.stringify({format:1,slots})+'\n',{durable:true,mode:0o600,followTargetSymlink:false});return result;
  });}
  loads():Map<string,number>{return this.transact(slots=>{const counts=new Map<string,number>();for(const s of slots)counts.set(s.agent,(counts.get(s.agent)??0)+1);return counts;});}
  syncParent(appId:string,parent:string,runtime:InternalTaskRuntimeStore):void{
    const state=runtime.snapshot(parent);if(!state)return;
    const facts=runtime.executionFacts(parent);
    this.transact(slots=>{for(const task of Object.values(state.tasks)){
      if(!['pending','offered','running'].includes(task.status)||facts.some(e=>e.taskId===task.taskId&&e.revision===task.executionRevision&&e.attempt===task.attempt&&e.stoppedAt!==undefined))continue;
      const slot:Slot={appId,parent,task:task.taskId,revision:task.executionRevision,attempt:task.attempt,agent:task.producerId,reserved:false};
      if(!slots.some(s=>key(s)===key(slot)))slots.push(slot);
    }});
  }
  /** Serialize acquire/claim/preparation/rollback for one logical action across
   * dispatchers. A failed claimant can never roll back a later owner's lease. */
  withReservationLock<T>(appId:string,action:InternalAction,fn:()=>T):T{
    const identity=JSON.stringify([appId,action.parentTaskId,action.taskId,action.planRevision,action.attempt]);
    const suffix=createHash('sha256').update(identity).digest('hex');
    return withFileLockSync(`${this.path}.reservation-${suffix}`,fn);
  }
  /** Roll back a reservation only from the withReservationLock critical section,
   * and only while no dispatch-preparation or external attempt can be proven.
   * Once any lifecycle timestamp exists, fail closed and retain the no-TTL slot
   * for the ordinary watchdog/reconciliation path. */
  releaseReservation(appId:string,action:InternalAction):void{
    withFileLockSync(this.path,()=>{
      const doc=existsSync(this.path)?JSON.parse(readFileSync(this.path,'utf8')):{format:1,slots:[]};
      if(doc.format!==1||!Array.isArray(doc.slots))throw new Error('corrupt_internal_capacity');
      const desired:Slot={appId,parent:action.parentTaskId,task:action.taskId!,revision:action.planRevision,attempt:action.attempt!,agent:'',reserved:true};
      const existing=(doc.slots as Slot[]).find(s=>key(s)===key(desired));if(!existing?.reserved)return;
      let execution:ReturnType<InternalTaskRuntimeStore['executionFacts']>[number]|undefined;
      try{
        const runtime=new InternalTaskRuntimeStore(this.dataDir,appId);
        execution=runtime.inspectExecutionFacts(action.parentTaskId).find(e=>e.taskId===desired.task&&e.revision===desired.revision&&e.attempt===desired.attempt);
      }catch(error){throw new Error('internal_capacity_release_unverified',{cause:error});}
      if(!execution)throw new Error('internal_capacity_release_unverified');
      if(execution.dispatchStartedAt!==undefined||execution.attemptedAt!==undefined||execution.offeredAt!==undefined)throw new Error('internal_capacity_release_after_dispatch');
      existing.reserved=false;
      atomicWriteFileSync(this.path,JSON.stringify({format:1,slots:doc.slots})+'\n',{durable:true,mode:0o600,followTargetSymlink:false});
    });
  }
  acquire(appId:string,action:InternalAction,agent:InternalAgentView):boolean{
    return this.transact((slots,view)=>{
      const desired:Slot={appId,parent:action.parentTaskId,task:action.taskId!,revision:action.planRevision,attempt:action.attempt!,agent:agent.appId,reserved:true};
      if(view(desired).unreadable)return false;
      const existing=slots.find(s=>key(s)===key(desired));if(existing?.reserved)return true;
      if(agent.availability!=='available')return false;
      // FIFO among ready tasks; dependencies not yet offered never head-block.
      for(const queued of slots){
        if(key(queued)===key(desired))break;
        if(queued.agent!==agent.appId||queued.reserved)continue;
        const {state}=view(queued);
        const task=state?.tasks[queued.task];
        if(task?.status==='offered'&&task.executionRevision===queued.revision&&task.attempt===queued.attempt)return false;
      }
      const capacity=agent.effectiveCapacity??agent.capacity??1;
      const reserved=slots.filter(s=>s.agent===agent.appId&&s.reserved).length;
      // Presence may already include our running reservations; use max, not sum.
      if(Math.max(reserved,agent.running??0)>=capacity)return false;
      if(existing)existing.reserved=true;else slots.push(desired);return true;
    });
  }
}
