import { InternalTaskBlockedStore } from './internal-task-blocked-store.js';
import { hasInternalTaskWorkerSession, InternalTaskWorkerInbox } from './internal-task-transport.js';
export interface InternalOutputSession { sessionId:string; larkAppId?:string; internalTask?:unknown }
/** Classification is host/disk backed, not model flags or target chat selection. */
export function internalWorkerOwnsSession(dataDir:string, appId:string, session:InternalOutputSession):boolean {
 return Object.hasOwn(session,'internalTask') || hasInternalTaskWorkerSession(dataDir,appId,session.sessionId);
}
export function assertInternalWorkerImAllowed(dataDir:string, appId:string, session:InternalOutputSession):void {
 if(internalWorkerOwnsSession(dataDir,appId,session)) throw new Error('internal_worker_im_forbidden_use_internal_task_report');
}
/** An unstructured final is not verified task success. Preserve it privately as
 * a failed/uncertain result for parent review; never publish it as a user reply. */
export function recordInternalWorkerOutputException(dataDir:string, appId:string, session:InternalOutputSession,
 turnId:string, code:string, detail?:string):void {
 if(!internalWorkerOwnsSession(dataDir,appId,session))return;
 const inbox=new InternalTaskWorkerInbox(dataDir,appId),blocked=new InternalTaskBlockedStore(dataDir,appId);
 if(blocked.activeForSession(session.sessionId,inbox.usesIndexedContinuations(session.sessionId)).some(r=>r.executor.turnId===turnId&&(r.phase==='waiting'||r.phase==='ready')))return;
 const offer=inbox.sessionOffer(session.sessionId);
 if(!offer || (offer.eventId!==turnId&&!blocked.continuationFor(session.sessionId,turnId)))throw new Error('internal_output_offer_unverified');
 if(inbox.hasReport(session.sessionId,'RESULT'))return;
 inbox.queueOutputException(session.sessionId,code,detail);
}
