import { compactInternalRecords, readHotRecord, terminalReceipt } from './internal-task-terminal-records.js';
import {listInternalActiveRecords,updateInternalActiveRecord} from './internal-task-active-records.js';
import { createHash } from 'node:crypto';
import { existsSync,mkdirSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isAskResult } from '../core/ask-types.js';
import { readExplicitAskReceipt,type ExplicitAskReceipt } from '../core/explicit-ask-continuation.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import type { InternalTaskEvent, InternalTaskState } from '../core/internal-task-state.js';
import type { InternalTaskEnvelope } from './internal-task-protocol.js';
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
export interface InternalConfirmationBinding {
 appId:string;parentTaskId:string;taskId:string;planRevision:number;attempt:number;blockId:string;
 executorAppId:string;executionChatId:string;executionRootId:string;
 askSessionId:string;requestId:string;requesterOpenId:string;chatId:string;rootMessageId?:string;
 question:string;blockedAt:number;
}
interface StoredBinding extends InternalConfirmationBinding {version:1;receiptIdentity:string;sent?:boolean;previousReceipts?:Array<{askSessionId:string;requestId:string;receiptIdentity:string}>}
function readAsk(dataDir:string,b:InternalConfirmationBinding):ExplicitAskReceipt {
 const r=readExplicitAskReceipt(join(dataDir,'explicit-ask-receipts'),{larkAppId:b.appId,sessionId:b.askSessionId,requestId:b.requestId});
 if(!r)throw new Error('internal_confirmation_ask_missing');
 const i=r.input,q=i?.questions?.[0];
 if(r.version!==1||!i||i.larkAppId!==b.appId||i.sessionId!==b.askSessionId||i.requestId!==b.requestId||i.originKind!=='host_explicit'
  ||i.chatId!==b.chatId||(i.rootMessageId??undefined)!==b.rootMessageId||i.answererOpenId!==b.requesterOpenId
  ||i.deliveryTarget||i.nativeGatewayOrigin||i.questions.length!==1||q?.prompt!==b.question||q.multiSelect===true||q.allowCustom!==false||q.input||q.inputMode
  ||q.options.length!==2||q.options[0].key!=='approve'||q.options[0].label!=='确认执行'||q.options[1].key!=='deny'||q.options[1].label!=='取消'
  ||!r.card?.askId||!r.card.cardMessageId||!r.card.cardDeliveredAt||r.card.cardDeliveredAt<b.blockedAt||!r.origin?.turnId)throw new Error('internal_confirmation_ask_mismatch');
 return r;
}
const receiptIdentity=(r:ExplicitAskReceipt)=>hash({input:r.input,origin:r.origin,card:r.card});
/** Bind an existing host Ask; this does not invent a new approval system or
 * authorize anything. Exact original requester/scope/question/choice semantics
 * are frozen before watching the broker's durable answer receipt. */
export class InternalTaskConfirmationStore {
 private dir:string;constructor(private dataDir:string,readonly appId:string){this.dir=join(dataDir,'internal-task-confirmation-v1',hash(appId));}
 private path(blockId:string){if(!/^[a-f0-9]{64}$/.test(blockId))throw new Error('invalid_confirmation_block');return join(this.dir,`${blockId}.json`);}
 bind(b:InternalConfirmationBinding):void {
  if(b.appId!==this.appId||!Number.isSafeInteger(b.blockedAt)||b.blockedAt<0)throw new Error('invalid_confirmation_binding');
  const r=readAsk(this.dataDir,b),next:StoredBinding={...structuredClone(b),version:1,receiptIdentity:receiptIdentity(r)};
  mkdirSync(this.dir,{recursive:true,mode:0o700});withFileLockSync(this.path(b.blockId),()=>{
   const closed = this.closed(b.blockId);
   if (closed) {
    if (closed.status === 'sent' && closed.fingerprint === hash(next)) return;
    throw new Error('confirmation_binding_conflict');
   }
   const old=this.read(b.blockId);if(old){
    const{sent:_sent,previousReceipts:_history,...identity}=old;
    if(canonicalJson(identity)===canonicalJson(next))return;
    const prior=readAsk(this.dataDir,old);
    if(receiptIdentity(prior)!==old.receiptIdentity)throw new Error('confirmation_ask_changed');
    const stable=(v:StoredBinding)=>{const{sent:_s,previousReceipts:_h,receiptIdentity:_r,requestId:_q,askSessionId:_a,...scope}=v;return scope;};
    const result=prior.result;
    const terminalNonDecision=!!result&&isAskResult(result,1)&&(result.kind==='timedOut'||result.kind==='invalidated'
     ||result.kind==='answered'&&result.by===old.requesterOpenId&&
       (!!result.comment||!!result.inputs?.some(v=>v)||!!result.customAnswers?.some(v=>v)||!!result.notes?.some(v=>v)
        ||result.answers[0].length!==1||!['approve','deny'].includes(result.answers[0][0])));
    if(old.sent||!terminalNonDecision||canonicalJson(stable(old))!==canonicalJson(stable(next))
     ||old.requestId===b.requestId||!r.card?.cardDeliveredAt||!prior.card?.cardDeliveredAt
     ||r.card.cardDeliveredAt<=prior.card.cardDeliveredAt)throw new Error('confirmation_binding_conflict');
    // A new request must also mean a new physical card. Reject returning to an
    // earlier request after multiple repair cycles, including after restart.
    const history=[...(old.previousReceipts??[]),{askSessionId:old.askSessionId,requestId:old.requestId,receiptIdentity:old.receiptIdentity}];
    for(const previous of history){
     if(previous.requestId===b.requestId)throw new Error('confirmation_binding_conflict');
     const historical=readAsk(this.dataDir,{...old,askSessionId:previous.askSessionId,requestId:previous.requestId});
     if(receiptIdentity(historical)!==previous.receiptIdentity)throw new Error('confirmation_ask_changed');
     if(historical.card?.askId===r.card?.askId||historical.card?.cardMessageId===r.card?.cardMessageId)throw new Error('confirmation_binding_conflict');
    }
    next.previousReceipts=[...(old.previousReceipts??[]),{askSessionId:old.askSessionId,requestId:old.requestId,receiptIdentity:old.receiptIdentity}];
   }
   atomicWriteFileSync(this.path(b.blockId),JSON.stringify(next),{mode:0o600,durable:true,followTargetSymlink:false});
   updateInternalActiveRecord(this.dir,next.blockId,!next.sent);
  });
 }
 private read(id:string):StoredBinding|undefined{const json=readHotRecord(this.path(id));if(json===undefined)return;const r=JSON.parse(json) as StoredBinding;if(r.version!==1||r.blockId!==id||r.appId!==this.appId)throw new Error('corrupt_confirmation_binding');return r;}
 private active(onError:(error:unknown,blockId:string)=>void):StoredBinding[]{
  return listInternalActiveRecords({directory:this.dir,scan:()=>{
   if(!existsSync(this.dir))return[];const rows:StoredBinding[]=[];
   for(const file of readdirSync(this.dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){const id=file.slice(0,-5);try{const r=this.read(id);if(r)rows.push(r);}catch(error){onError(error,id);}}return rows;
  },read:id=>this.read(id),key:r=>r.blockId,active:r=>!r.sent,onError:(id,error)=>onError(error,id)});
 }
 pending(onError:(error:unknown,blockId:string)=>void=()=>{}):InternalTaskEnvelope[]{if(!existsSync(this.dir))return[];const results:InternalTaskEnvelope[]=[];
  for(const b of this.active(onError)){try{
   const r=readAsk(this.dataDir,b);if(receiptIdentity(r)!==b.receiptIdentity)throw new Error('confirmation_ask_changed');
   if(!r.result)continue;if(!isAskResult(r.result,1)||r.result.kind!=='answered'||r.result.by!==b.requesterOpenId||r.result.timedOut!==false)continue;
   if(r.result.comment||r.result.inputs?.some(v=>v)||r.result.customAnswers?.some(v=>v)||r.result.notes?.some(v=>v)||r.result.answers[0].length!==1)continue;
   const answer=r.result.answers[0][0];if(answer!=='approve'&&answer!=='deny')continue;
   results.push({version:1,eventId:hash(['confirmation',b.blockId,b.requestId,answer]),kind:'CONFIRMATION' as InternalTaskEnvelope['kind'],sourceAppId:b.appId,targetAppId:b.executorAppId,
    parentTaskId:b.parentTaskId,taskId:b.taskId,planRevision:b.planRevision,attempt:b.attempt,seq:5,executionChatId:b.executionChatId,executionRootId:b.executionRootId,
    payload:{blockId:b.blockId,outcome:answer==='approve'?'approved':'denied'}});
  }catch(error){onError(error,b.blockId);}}return results;
 }
 /** The durable Ask receipt is the source of truth. Terminal non-decisions
  * must wake the owner for repair, never masquerade as approval or user denial.
  * The reducer persists/deduplicates the stable event; no polling model is used. */
 failures(onError:(error:unknown,blockId:string)=>void=()=>{}):InternalTaskEvent[]{
  if(!existsSync(this.dir))return[];const events:InternalTaskEvent[]=[];
  for(const b of this.active(onError)){try{
   const r=readAsk(this.dataDir,b);if(receiptIdentity(r)!==b.receiptIdentity)throw new Error('confirmation_ask_changed');
   if(!r.result)continue;
   const result=r.result;
   const exact=isAskResult(result,1)&&result.kind==='answered'&&result.by===b.requesterOpenId&&result.timedOut===false
    &&!result.comment&&!result.inputs?.some(v=>v)&&!result.customAnswers?.some(v=>v)&&!result.notes?.some(v=>v)
    &&result.answers[0].length===1&&['approve','deny'].includes(result.answers[0][0]);
   if(exact)continue;
   const issue=isAskResult(result,1)&&result.kind==='timedOut'?'confirmation_expired'
    :isAskResult(result,1)&&result.kind==='invalidated'?'confirmation_closed':'confirmation_answer_requires_review';
   events.push({kind:'block_issue',eventId:hash(['confirmation-issue',b.blockId,b.requestId,result]),parentTaskId:b.parentTaskId,
    planRevision:b.planRevision,taskId:b.taskId,attempt:b.attempt,blockId:b.blockId,issue});
  }catch(error){onError(error,b.blockId);}}return events;
 }
 private closed(blockId: string): {status: 'sent'|'retired'; fingerprint: string} | undefined {
  const raw = terminalReceipt(this.dir, blockId);
  if (raw === undefined) return;
  const row = JSON.parse(raw);
  if (row.blockId !== blockId || row.appId !== this.appId || !['sent','retired'].includes(row.status)
    || !/^[a-f0-9]{64}$/.test(row.fingerprint)) throw new Error('invalid_confirmation_receipt');
  return row;
 }
 /** A timed-out Ask is repairable. Only a sent decision or positive
  * evidence of a permanent execution transition can retire the binding. */
 compactTerminals(snapshot?: (parentId: string) => InternalTaskState | undefined,
   onError: (path: string, error: unknown) => void = () => {}): number {
  return compactInternalRecords(this.dir, (blockId, json) => {
   const row = JSON.parse(json) as StoredBinding;
   if (row.version !== 1 || row.appId !== this.appId || row.blockId !== blockId
     || !/^[a-f0-9]{64}$/.test(row.receiptIdentity)) throw new Error('corrupt_confirmation_binding');
   const {sent, previousReceipts: _history, ...binding} = row;
   if (sent !== true) {
    const state = snapshot?.(row.parentTaskId);
    if (!state || state.parentTaskId !== row.parentTaskId || state.planRevision < row.planRevision) return;
    const task = state.tasks[row.taskId];
    // NOTE: a bare `failed` at the same revision/attempt is intentionally NOT a
    // retirement condition for an unsent binding: release_no_effect can revive
    // such a task back to pending (clearing blocks) and the same business block
    // is then re-asked with a new physical card. Archiving it as `retired` would
    // make bind() reject the legitimate same-blockId rebind forever. A failed
    // binding is still retired once the revision/attempt advances, the task
    // completes/is cancelled, or the block is resumed.
    const retired = state.phase === 'cancelled' || (task && (
     task.executionRevision > row.planRevision || task.executionRevision === row.planRevision && (
      task.attempt > row.attempt || task.attempt === row.attempt && task.producerId === row.executorAppId && (
       task.resumedBlocks?.includes(blockId) || ['cancelled','completed'].includes(task.status)))));
    if (!retired) return;
   }
   return JSON.stringify({appId:this.appId, blockId, status:sent === true ? 'sent' : 'retired', fingerprint:hash(binding)});
  }, onError);
 }
 sent(blockId:string):void {
  withFileLockSync(this.path(blockId),()=>{
   const closed=this.closed(blockId);
   if(closed?.status==='retired')throw new Error('confirmation_binding_retired');
   if(closed)return;
   const r=this.read(blockId);
   if(!r)throw new Error('confirmation_binding_missing');
   if(!r.sent)atomicWriteFileSync(this.path(blockId),JSON.stringify({...r,sent:true}),{mode:0o600,durable:true,followTargetSymlink:false});
   updateInternalActiveRecord(this.dir,blockId,false);
  });
 }
}

/** A genuine historical approval is not permission to release a cancelled,
 * superseded, or already resolved execution. Used at first send and redelivery. */
export function isCurrentInternalConfirmation(envelope: InternalTaskEnvelope, state: InternalTaskState | undefined): boolean {
 const task=state?.tasks[envelope.taskId],blockId=envelope.payload.blockId;
 return envelope.kind==='CONFIRMATION' && state?.parentTaskId===envelope.parentTaskId && state.phase!=='cancelled'
  && !!task && task.executionRevision===envelope.planRevision && task.attempt===envelope.attempt
  && task.producerId===envelope.targetAppId && ['offered','running'].includes(task.status)
  && typeof blockId==='string' && task.blocks?.[blockId]?.reason==='confirmation_needed'
  && !task.resumedBlocks?.includes(blockId);
}
