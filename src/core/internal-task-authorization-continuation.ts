import type { DaemonSession } from './types.js';
import type { TrustedCaller } from '../types.js';
import type { InternalTaskBlockedStore,InternalTaskBlockRecord } from '../services/internal-task-blocked-store.js';
import type { InternalTaskExecutionAuthority } from '../services/internal-task-execution-authority.js';
import type { InternalTaskWorkerInbox } from '../services/internal-task-transport.js';
import { continueAfterExternalAuthorization,externalAuthorizationContinuationDeps } from './external-authorization-continuation.js';
import * as sessionStore from '../services/session-store.js';
/** Reuses native continuation admission/worker IPC, not whole OFFER replay.
 * Only host-created ready checkpoints can mint this new executor binding. */
export async function continueInternalTaskAuthorization(record:InternalTaskBlockRecord,options:{
 session(id:string):DaemonSession|undefined;store:InternalTaskBlockedStore;
 authority:InternalTaskExecutionAuthority;inbox:InternalTaskWorkerInbox;
 /** Restart path: the in-memory terminal marker is gone, so an exact durable
  * native-terminal proof for this executor may substitute for it. Live
  * generation/worker and authority fences below still apply. */
 durableTerminal?(record:InternalTaskBlockRecord):boolean;
}):Promise<string>{
 const ds=options.session(record.executor.sessionId);
 const memoryTerminal=ds?.lastTurnTerminalTurnId===record.executor.turnId;
 const durableTerminal=!memoryTerminal&&options.durableTerminal?.(record)===true;
 if(!ds||ds.workerGeneration!==record.executor.workerGeneration||(!memoryTerminal&&!durableTerminal))return'worker_not_ready';
 if(!ds.session.cliSessionId){options.store.transition(record.id,'needs_recovery');return'worker_not_ready';}
 const initial=options.authority.resolve(record.executor);
 if(!initial||!['verified','independent_remote'].includes(initial.status)
   ||initial.status==='independent_remote'&&record.request.kind!=='confirmation')return'caller_mismatch';
 const original=initial.status==='verified'?initial.origin:undefined;
 const caller:TrustedCaller={senderType:'bot',requestLarkAppId:original?.appId??record.executor.appId,
   ...(original?{requestUserOpenId:original.userOpenId,requestUserUnionId:original.userUnionId,verifiedEmail:original.verifiedEmail}:{})};
 const turnId=`bmx-internal-authorized-${record.id}`;
 let boundTurn=record.executor.turnId;
 const live=()=>{
  const r=options.store.read(record.id),a=options.authority.resolve({...record.executor,turnId:boundTurn});
  return options.session(record.executor.sessionId)===ds&&ds.workerGeneration===record.executor.workerGeneration
   &&!!r&&['ready','consumed'].includes(r.phase)&&!options.inbox.cancelledSessions().includes(ds.session.sessionId)
   &&(a?.status==='verified'&&initial.status==='verified'&&JSON.stringify(a.origin)===JSON.stringify(initial.origin)
     ||a?.status==='independent_remote'&&initial.status==='independent_remote');
 };
 const outcome=await continueAfterExternalAuthorization(ds,{turnId:record.executor.turnId,
   wait:{openId:original?.userOpenId??'',turnIds:[record.executor.turnId]}},{
  ...externalAuthorizationContinuationDeps,callerOf:()=>caller,mayTalk:()=>live(),
  validateInternalCaller:(_ds,c)=>c===caller&&live(),supportsBackend:()=>true,
  continuationTurnId:()=>turnId,prepareIdentity:async()=>{},
  prompt:()=>`[BOTMUX_INTERNAL_CHECKPOINT_READY] Checkpoint ${record.id} is ready. Resume the interrupted ${record.request.kind} step in this native task context. Do not replay completed actions or uncertain writes. Report only through botmux internal-task report; do not message users.`,
 },{
  fence:()=>live()?undefined:'wait_superseded',
  reserve:async id=>{
   if(id!==turnId||!live()||!options.store.claimContinuation(record.id,record.executor,id))return false;
   // Signed authority still re-derives the original source task, route, attempt,
   // cancellation and user on every operation. No identity comes from prompt.
   const binding=options.authority.prepare(ds.session,id);
   Object.assign((ds.session as sessionStore.InternalTaskSession).internalTask,{authorityMode:binding.mode,authorityBindingId:binding.bindingId});
   sessionStore.updateSession(ds.session);boundTurn=id;return true;
  },
  onDispatch:outcome=>{options.store.finishContinuation(record.id,outcome);
   const released=options.store.read(record.id);
   if(released?.phase==='consumed'&&released.continuation?.phase===outcome&&live())options.inbox.queueResumed(ds.session.sessionId,record.id);},
 });
 const saved=options.store.read(record.id);
 if(saved?.continuation?.phase==='reserved'&&outcome!=='submitted'&&outcome!=='dispatch_unknown')options.store.transition(record.id,'needs_recovery');
 return outcome;
}
