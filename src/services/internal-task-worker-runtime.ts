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
    if (state.live && blocked?.activeForSession(accepted.sessionId).some(r=>r.phase==='waiting'||r.phase==='ready')) { controls.queueHeartbeat(accepted.sessionId,now); continue; }
    if (state.terminal || (!state.live && !state.preparing)) controls.queueUnknownExecution(accepted.sessionId);
    else if (controls.hasReport(accepted.sessionId,'STARTED')) controls.queueHeartbeat(accepted.sessionId,now);
    }catch(error){onError?.(error);}
  }
}
