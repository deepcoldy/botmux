import { InternalTaskBlockedStore } from './internal-task-blocked-store.js';
import type { InternalTaskWorkerInbox } from './internal-task-transport.js';
import { validateInternalTaskResult } from '../core/internal-task-state.js';
export const INTERNAL_TASK_REPORT_ROUTE = '/api/internal-tasks/report';
const listeners = new Map<string, (sessionId: string, turnId: string) => void>();
export function setInternalWorkerNativeReceiptHandler(appId: string, handler: (sessionId: string, turnId: string) => void): () => void {
  listeners.set(appId, handler); return () => { if (listeners.get(appId) === handler) listeners.delete(appId); };
}
/** Called only after host native input receipt validation, never worker admission. */
export function notifyInternalWorkerNativeReceipt(appId: string, sessionId: string, turnId: string): void {
  listeners.get(appId)?.(sessionId, turnId);
}
/** A supervisor exit or ambiguous/cancelled status is not a native close proof.
 * Persistent tmux/relay/remote backends may continue executing independently. */
export function isInternalWorkerNativeStopProof(terminal:{status:string;backgroundTasks?:number;authorityHeldForBackground?:boolean}):boolean{
 return terminal.status==='completed'&&!terminal.authorityHeldForBackground&&(terminal.backgroundTasks===undefined||terminal.backgroundTasks===0);
}
const stopListeners=new Map<string,(sessionId:string,turnId:string,workerGeneration:number,reason:'native_terminal')=>void>();
export function setInternalWorkerSlotStopHandler(appId:string,handler:NonNullable<ReturnType<typeof stopListeners.get>>):()=>void{
 stopListeners.set(appId,handler);return()=>{if(stopListeners.get(appId)===handler)stopListeners.delete(appId);};
}
/** Called only by host-verified native terminal callbacks; supervisor exit is insufficient. */
export function notifyInternalWorkerSlotStopped(appId:string,sessionId:string,turnId:string,workerGeneration:number,reason:'native_terminal'):void{
 stopListeners.get(appId)?.(sessionId,turnId,workerGeneration,reason);
}
export function validateInternalWorkerReport(value: unknown): asserts value is {outcome: 'completed'|'failed';evidence:string[];output: unknown;sideEffect:'none'|'confirmed'|'unknown'} {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['outcome','evidence','output','sideEffect'].includes(k))) throw new Error('invalid_internal_worker_report');
  const p = value as Record<string, unknown>;
  if (p.outcome !== 'completed' && p.outcome !== 'failed') throw new Error('invalid_internal_worker_outcome');
  validateInternalTaskResult({ evidence:p.evidence,output:p.output,sideEffect:p.sideEffect }, p.outcome);
}

/** Host-only liveness reconciliation. Never resubmit an uncertain business input.
 * Recovery RESULT uses a distinct event identity so a later authentic result is
 * retained by the parent as a conflicting/late fact, not discarded locally. */
export function reconcileInternalWorkerExecutions(controls: InternalTaskWorkerInbox,
  inspect: (sessionId: string, turnId: string) => { live: boolean; terminal: boolean; preparing?: boolean }, now = Date.now(), blocked?: InternalTaskBlockedStore,onError?:(error:unknown)=>void): void {
  for (const accepted of controls.startedExecutions((_id,error)=>onError?.(error))) {
    try {
    controls.queueReport(accepted.sessionId,'ACK',{});
    if (controls.hasReport(accepted.sessionId,'RESULT') || controls.hasReport(accepted.sessionId,'RESULT',':recovery')) continue;
    const state = inspect(accepted.sessionId,accepted.offer.eventId);
    if (state.live && blocked?.activeForSession(accepted.sessionId,controls.usesIndexedContinuations(accepted.sessionId)).some(r=>r.phase==='waiting'||r.phase==='ready')) { controls.queueHeartbeat(accepted.sessionId,now); continue; }
    if (state.terminal || (!state.live && !state.preparing)) controls.queueUnknownExecution(accepted.sessionId);
    else if (controls.hasReport(accepted.sessionId,'STARTED')) controls.queueHeartbeat(accepted.sessionId,now);
    }catch(error){onError?.(error);}
  }
}

/** Program-only cancellation. A native close readback callback, not the close
 * return value or supervisor exit, is the sole release authority. Unknowns keep
 * a durable bounded retry and an unknown business result for parent review. */
export async function reconcileInternalWorkerCancellation(controls:InternalTaskWorkerInbox,sessionId:string,
 close:(onStopped:()=>void)=>Promise<{ok:boolean;outcome?:string}>,now=Date.now(),timeoutMs=35000):Promise<'stopped'|'reconcile'> {
 controls.deferCancellation(sessionId,'native_close_pending',now);
 const slot=controls.slotExecution(sessionId);
 if (!slot) {
   // Disappearance alone is not evidence of a successful stop. Keep the
   // deferred request until the durable receipt or active index recovers.
   return controls.settleStoppedCancellation(sessionId) ? 'stopped' : 'reconcile';
 }
 let timer:ReturnType<typeof setTimeout>|undefined;
 try {
   let { workerGeneration, turnId } = slot;
   if (workerGeneration === null && turnId === null) {
     // A claimed admission slot whose native execution never bound a
     // generation/turn means the worker never started (startup hydration or
     // session creation failed before bindSlotExecution). Attempt the proven
     // no-start release; only a confirmed release may settle cancellation.
     let released = false;
     try {
       released = controls.releaseSlot(sessionId, { reason:'never_started', workerGeneration:null, turnId:null }) === true;
     } catch {
       // Overtaken by a bind in the release gap, or the two-phase finalize
       // could not commit. Re-read the binding below.
       released = false;
     }
     if (released) {
       controls.cancellationHandled(sessionId);
       return 'stopped';
     }
     const rebound = controls.slotExecution(sessionId);
     if (rebound && rebound.workerGeneration !== null && rebound.turnId !== null) {
       // A startup bound the exact generation/turn during the release gap:
       // fall through to the precise generation-bound native-close path.
       workerGeneration = rebound.workerGeneration;
       turnId = rebound.turnId;
     } else {
       // Release not confirmed and no binding won: keep the durable
       // reconciliation pending instead of marking cancellation handled.
       throw new Error('never_started_release_unconfirmed');
     }
   }
   if (workerGeneration !== null && turnId !== null) {
     // A joined or delayed callback may belong to a previous execution.
     // Require a host-persisted receipt matching this exact slot both when
     // recovering and after close returns. releaseSlot also checks the current
     // binding inside its write transaction.
     const hasReceipt = () => controls.hasNativeClose(sessionId, workerGeneration, turnId);
     let confirmed = hasReceipt();
     if (!confirmed) {
       let notified = false;
       const result = await Promise.race([
         close(() => { notified = true; }),
         new Promise<{ok:boolean;outcome?:string}>(resolve => {
           timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
           timer.unref?.();
         }),
       ]);
       confirmed = result.ok && result.outcome === 'closed' && notified && hasReceipt();
     }
     if (confirmed) {
       const released = controls.releaseSlot(sessionId, { reason:'native_close', workerGeneration, turnId }) === true;
       if (released) {
         controls.cancellationHandled(sessionId);
         return 'stopped';
       }
       // False means the slot was already gone or finalization was overtaken;
       // fall through to durable reconciliation rather than declaring stopped.
     }
   }
 }catch{/* Exact native outcome may be unknown; never fabricate a stop proof. */}
 finally{if(timer)clearTimeout(timer);}
 controls.deferCancellation(sessionId,'native_close_unconfirmed',now);
 if(!controls.hasReport(sessionId,'RESULT'))controls.queueUnknownExecution(sessionId);
 return 'reconcile';
}
