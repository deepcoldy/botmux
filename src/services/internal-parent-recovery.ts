import type {InternalParentWaitCoordinator,InternalParentWaitRecord} from '../core/internal-parent-wait.js';
import type {InternalTaskRuntimeStore} from '../core/internal-task-runtime-store.js';
/** Shared by the daemon recovery driver and its fault-injection tests. */
export async function recoverInternalParentWakeActions(input:{appId:string;coordinator:InternalParentWaitCoordinator;runtime:InternalTaskRuntimeStore;
 onRecord?:(record:InternalParentWaitRecord)=>Promise<void>;onError?:(error:unknown,record?:InternalParentWaitRecord)=>void}):Promise<void>{
 const {coordinator,runtime}=input;
 for(const record of coordinator.store.listActive((_path,error)=>input.onError?.(error))){
  if(record.turn.larkAppId!==input.appId||['delivered','aborted','cancelled_waiting_delivery'].includes(record.phase))continue;
  try{
   if(runtime.snapshot(record.parentTaskId)?.phase==='cancelled'){coordinator.store.markCancelled(record.turn);continue;}
   if(record.phase==='resumed')continue;
   for(const action of runtime.pendingActions(record.parentTaskId))if(action.kind==='wake_review'&&action.planRevision===record.planRevision)coordinator.store.queueWake(record.turn,action.id);
   await coordinator.tick(record.turn);
   const next=coordinator.store.read(record.turn);if(next)await input.onRecord?.(next);
  }catch(error){input.onError?.(error,record);}
 }
}
