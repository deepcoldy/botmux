import { canonicalJson } from '../utils/canonical-input-hash.js';
import { InternalTaskBlockedStore,validateInternalTaskBlockRequest,type InternalTaskBlockRequest,type InternalTaskBlockRecord } from './internal-task-blocked-store.js';
import type { InternalTaskAuthorityContext,InternalTaskExecutor } from './internal-task-authority.js';
import type { InternalTaskWorkerInbox } from './internal-task-transport.js';
export const INTERNAL_TASK_BLOCK_ROUTE='/api/internal-tasks/block';
export interface InternalTaskBlockStatus {id:string;status:'pending'|'ready'|'cancelled'|'needs_recovery'}
export type InternalTaskBlockCommand={action:'begin';request:InternalTaskBlockRequest}|{action:'probe';request:InternalTaskBlockRequest}|{action:'check';id:string};
type Handler=(executor:InternalTaskExecutor,command:InternalTaskBlockCommand)=>Promise<InternalTaskBlockStatus>;
const handlers=new Map<string,Handler>();
export function setInternalTaskBlockHandler(appId:string,handler:Handler):()=>void{handlers.set(appId,handler);return()=>{if(handlers.get(appId)===handler)handlers.delete(appId);};}
/** Capacity settlement may be deferred only while a checkpoint is still
 * resumable (waiting for a decision/readiness or ready to continue). A
 * needs_recovery checkpoint is parked for uncertain reconciliation and must
 * not pin the worker slot forever after a host restart. */
export function internalBlockSettlementDefers(store:InternalTaskBlockedStore,sessionId:string):boolean{
 return store.activeForSession(sessionId).some(r=>r.phase==='waiting'||r.phase==='ready');
}
export async function handleInternalTaskBlock(executor:InternalTaskExecutor,command:InternalTaskBlockCommand):Promise<InternalTaskBlockStatus>{const handler=handlers.get(executor.appId);if(!handler)throw new Error('internal_block_host_unavailable');return handler(executor,command);}
/** Used by verified tool-identity routes; failure to register is a hard denial,
 * never permission to request authentication as the child Bot or its owner. */
export function registerInternalTaskBlock(executor:InternalTaskExecutor,request:InternalTaskBlockRequest):Promise<InternalTaskBlockStatus>{validateInternalTaskBlockRequest(request);return handleInternalTaskBlock(executor,{action:'begin',request});}
export class InternalTaskBlockedRuntime {
 readonly store:InternalTaskBlockedStore;
 constructor(private readonly options:{dataDir:string;appId:string;inbox:InternalTaskWorkerInbox;
  authority(executor:InternalTaskExecutor):InternalTaskAuthorityContext|undefined;
  current(executor:InternalTaskExecutor):boolean;
  probe(executor:InternalTaskExecutor,request:InternalTaskBlockRequest):Promise<'ready'|'pending'|'blocked'>;
  notify?():void;
  onError?:(error:unknown)=>void;
  terminal?(executor:InternalTaskExecutor):boolean;
  continueTerminal?(record:InternalTaskBlockRecord):Promise<void>;
 }){this.store=new InternalTaskBlockedStore(options.dataDir,options.appId);}
 private live(executor:InternalTaskExecutor,request:InternalTaskBlockRequest){const a=this.options.authority(executor);return this.options.current(executor)&&(a?.status==='verified'||request.kind==='confirmation'&&a?.status==='independent_remote');}
 async handle(executor:InternalTaskExecutor,command:InternalTaskBlockCommand):Promise<InternalTaskBlockStatus>{
  if(executor.appId!==this.options.appId)throw new Error('internal_block_wrong_app');
  if(command.action==='probe'){
   validateInternalTaskBlockRequest(command.request);if(!this.live(executor,command.request))throw new Error('internal_block_original_authority_unverified');
   const status=command.request.kind==='confirmation'?'pending':await this.options.probe(executor,command.request);
   return{id:'',status:this.live(executor,command.request)&&status==='ready'?'ready':status==='blocked'?'needs_recovery':'pending'};
  }
  if(command.action==='begin'){
   validateInternalTaskBlockRequest(command.request);if(!this.live(executor,command.request))throw new Error('internal_block_original_authority_unverified');
   const offer=this.options.inbox.sessionOffer(executor.sessionId);
   if(!offer||(offer.eventId!==executor.turnId&&!this.store.continuationFor(executor.sessionId,executor.turnId))||this.options.inbox.isCancelled(executor.sessionId))throw new Error('internal_block_offer_inactive');
   const readiness=command.request.kind==='confirmation'?'pending':await this.options.probe(executor,command.request);
   if(!this.live(executor,command.request)||this.options.inbox.isCancelled(executor.sessionId))throw new Error('internal_block_executor_changed');
   if(readiness==='ready')return{id:'',status:'ready'};
   if(readiness==='blocked')throw new Error('internal_block_authority_revoked');
   const r=this.store.create({executor,request:command.request,parentTaskId:offer.parentTaskId,taskId:offer.taskId,planRevision:offer.planRevision,attempt:offer.attempt});
   this.options.inbox.queueBlocked(executor.sessionId,r.id,command.request.kind==='authentication'?'credential_needed':'confirmation_needed',command.request as unknown as Record<string,unknown>);
   this.options.notify?.();return{id:r.id,status:r.phase==='cancelled'||r.phase==='needs_recovery'?r.phase:'pending'};
  }
  const r=this.store.read(command.id);if(!r)throw new Error('internal_block_not_found');return this.check(r,executor);
 }
 /** Background provider checks never invoke a model while pending. A finished
  * native turn resumes once, in its existing context, only after readiness. */
 async tick():Promise<void>{
  for(const r of this.store.listActive((_id,error)=>this.options.onError?.(error))){
   try{
   if(!['waiting','ready'].includes(r.phase)||r.continuation||!this.options.terminal?.(r.executor))continue;
   const status=await this.check(r,r.executor,false);
   if(status.status==='ready')await this.options.continueTerminal?.(this.store.read(r.id)!);
   }catch(error){this.options.onError?.(error);}
  }
 }
 /** Boot-only convergence of durable active checkpoints after a host restart.
  * The in-memory terminal marker is gone, so admission must be re-derived from
  * durable evidence: an exact write-ahead terminal proof plus a live matching
  * executor and still-valid authority. Approved ready checkpoints without that
  * evidence, or with an already-claimed continuation whose dispatch outcome is
  * unknown, are parked in needs_recovery and their session capacity is
  * reconciled through the exact durable proof / unknown RESULT path. No
  * business input is replayed. The continuation claim CAS and phase
  * transitions make this safe to overlap with the live tick. */
 async recoverRestart():Promise<{continued:string[];recovered:string[];reconciled:string[];deferred:string[]}>{
  const result={continued:[] as string[],recovered:[] as string[],reconciled:[] as string[],deferred:[] as string[]};
  for(const record of this.store.listActive((_id,error)=>this.options.onError?.(error))){
   try{
    let r=this.store.read(record.id)??record;
    if(r.phase==='waiting'&&r.request.kind==='confirmation'){
     // A durable human decision may already be recorded even if the block had
     // not been check()ed before the crash. It is host-attested, so it must not
     // keep pinning capacity after restart; denied is terminal like check().
     const decision=this.options.inbox.confirmation(r.executor.sessionId,r.id);
     if(decision==='denied'){this.store.transition(r.id,'cancelled');result.recovered.push(r.id);continue;}
     if(decision==='approved'){this.store.transition(r.id,'ready');r=this.store.read(r.id)??r;}
    }
    if(r.phase==='waiting'){result.deferred.push(r.id);continue;}
    if(r.phase==='needs_recovery'){if(this.reconcileCapacity(r))result.reconciled.push(r.id);continue;}
    if(r.phase!=='ready')continue;
    const durableTerminal=this.options.inbox.findDurableTerminalProof(r.executor.sessionId,r.executor.turnId,r.executor.workerGeneration);
    const safeToContinue=!r.continuation&&!!durableTerminal&&this.live(r.executor,r.request)&&!!this.options.continueTerminal;
    if(safeToContinue){
     // The claim CAS inside continueTerminal arbitrates against the live tick
     // and any concurrent recovery pass; a lost claim never dispatches twice.
     await this.options.continueTerminal!(this.store.read(r.id)??r);
     const after=this.store.read(r.id);
     if(after&&after.phase==='ready'&&!after.continuation){
      // The continuation admission declined before claiming (e.g. the live
      // worker became unready). Never retry blindly from the boot-only pass:
      // park for uncertain reconciliation rather than leaving a wedged ready
      // checkpoint that the memory-gated tick can no longer reach.
      this.store.transition(r.id,'needs_recovery');
      const parked=this.store.read(r.id)??after;
      if(this.reconcileCapacity(parked))result.reconciled.push(r.id);
      result.recovered.push(r.id);
     }else result.continued.push(r.id);
     continue;
    }
    this.store.transition(r.id,'needs_recovery');
    const parked=this.store.read(r.id)??r;
    if(this.reconcileCapacity(parked))result.reconciled.push(r.id);
    result.recovered.push(r.id);
   }catch(error){this.options.onError?.(error);}
  }
  return result;
 }
 /** Complete capacity accounting for a checkpoint that can no longer be safely
  * auto-resumed. An exact durable terminal/close proof releases the slot through
  * the existing proof-verified path (one STOPPED, never synthesized). Without a
  * precise proof the uncertain RESULT is recorded and the bound slot is left
  * for exact native-close/terminal reconciliation; it is never force-released. */
 private reconcileCapacity(r:InternalTaskBlockRecord):boolean{
  const sessionId=r.executor.sessionId;
  const slot=this.options.inbox.slotExecution(sessionId);
  if(!slot||slot.workerGeneration===null||slot.turnId===null)return false;
  // Idempotent uncertain outcome for the parent; deterministic event identity.
  // Best-effort: a report-write failure must not block a proof-verified slot
  // release below (the pump replays the report independently).
  if(!this.options.inbox.hasReport(sessionId,'RESULT')
    &&!this.options.inbox.hasReport(sessionId,'RESULT',':recovery')
    &&!this.options.inbox.hasReport(sessionId,'RESULT',':output-exception')){
   try{this.options.inbox.queueUnknownExecution(sessionId);}catch(error){this.options.onError?.(error);}
  }
  const terminalProof=this.options.inbox.findDurableTerminalProof(sessionId,slot.turnId,slot.workerGeneration);
  if(terminalProof){
   this.options.inbox.releaseSlot(sessionId,{reason:'native_terminal',workerGeneration:terminalProof.workerGeneration,turnId:terminalProof.turnId});
   return true;
  }
  if(this.options.inbox.hasNativeClose(sessionId,slot.workerGeneration,slot.turnId)){
   this.options.inbox.releaseSlot(sessionId,{reason:'native_close',workerGeneration:slot.workerGeneration,turnId:slot.turnId});
   return true;
  }
  return false;
 }
 private async check(record:InternalTaskBlockRecord,executor:InternalTaskExecutor,consume=true):Promise<InternalTaskBlockStatus>{
  if(canonicalJson(record.executor)!==canonicalJson(executor))throw new Error('internal_block_executor_changed');
  if(this.options.inbox.isCancelled(executor.sessionId)){this.store.transition(record.id,'cancelled');return{id:record.id,status:'cancelled'};}
  if(!this.live(executor,record.request)){this.store.transition(record.id,'needs_recovery');return{id:record.id,status:'needs_recovery'};}
  if(record.phase==='cancelled'||record.phase==='needs_recovery')return{id:record.id,status:record.phase};
  // Even a previously ready/consumed checkpoint rechecks current provider
  // authorization before replying. No cached ready result bypasses revocation.
  const decision=record.request.kind==='confirmation'?this.options.inbox.confirmation(executor.sessionId,record.id):undefined;
  if(decision==='denied'){this.store.transition(record.id,'cancelled');return{id:record.id,status:'cancelled'};}
  const probe=record.request.kind==='confirmation'?(decision==='approved'?'ready':'pending'):await this.options.probe(executor,record.request);
  if(this.options.inbox.isCancelled(executor.sessionId)){this.store.transition(record.id,'cancelled');return{id:record.id,status:'cancelled'};}
  if(!this.live(executor,record.request)){this.store.transition(record.id,'needs_recovery');return{id:record.id,status:'needs_recovery'};}
  if(probe==='blocked'){this.store.transition(record.id,'needs_recovery');return{id:record.id,status:'needs_recovery'};}
  if(probe!=='ready')return{id:record.id,status:'pending'};
  if(record.phase!=='consumed'){this.store.transition(record.id,'ready');if(consume)this.store.consume(record.id,executor);}
  if(!consume)return{id:record.id,status:'ready'};
  this.options.inbox.queueResumed(executor.sessionId,record.id);this.options.notify?.();
  return{id:record.id,status:'ready'};
 }
}
