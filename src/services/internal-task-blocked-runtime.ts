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
