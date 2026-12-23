import type {InternalParentWaitRecord,InternalParentWaitStore} from '../core/internal-parent-wait.js';
import type {SessionContractStore} from './session-contract-store.js';
import {sameRuntime} from './session-contract.js';

/** Recovery consults the independent native-input and session-execution ledgers.
 * Wait phase/terminalAt are projections, never evidence for themselves. */
export function probeInternalParentTerminal(record:InternalParentWaitRecord, contracts:SessionContractStore, waits:InternalParentWaitStore,
 liveWorkerGeneration?:number):'confirmed'|'running'|'unknown' {
 const accepted=waits.nativeAcceptance(record.turn);
 if(!accepted||accepted.workerGeneration!==record.execution.workerGeneration||accepted.runtimeBindingId!==record.execution.runtimeBindingId
  ||accepted.nativeSessionId!==record.execution.nativeSessionId||accepted.nativeTurnId!==record.execution.nativeTurnId)return 'unknown';
 const ref={appId:record.turn.larkAppId,sessionId:record.turn.sessionId};
 const binding=contracts.binding(ref,record.execution.runtimeBindingId);
 const execution=contracts.executions(ref,record.turn.turnId,record.turn.dispatchAttempt)[0];
 if(!binding||binding.worker.generation!==record.execution.workerGeneration||!execution||!sameRuntime(execution.runtime,binding.ref)
  ||binding.identity?.nativeSessionId && binding.identity.nativeSessionId!==record.execution.nativeSessionId)return 'unknown';
 if(execution.terminal?.evidence==='native_terminal'&&['succeeded','failed','cancelled'].includes(execution.phase))return 'confirmed';
 return liveWorkerGeneration===record.execution.workerGeneration&&['accepted','running','waiting_input','blocked'].includes(execution.phase)?'running':'unknown';
}
export function probeInternalParentWake(record:InternalParentWaitRecord,waits:InternalParentWaitStore,contracts:SessionContractStore,
 bootId:string,restored:boolean,admissionAbsenceAuthoritative=true):'accepted'|'refused'|'unknown' {
 const dispatch=record.wake?.dispatch;
 if(!record.wake||!dispatch)return 'unknown';
 const turn={larkAppId:record.turn.larkAppId,sessionId:dispatch.sessionId,turnId:record.wake.stableTurnId,dispatchAttempt:dispatch.dispatchAttempt};
 const receipt=waits.nativeAcceptance(turn);
 if(receipt&&receipt.workerGeneration===dispatch.workerGeneration){
  waits.recordWakeAcceptance(record.turn,turn.turnId,{sessionId:dispatch.sessionId,dispatchAttempt:dispatch.dispatchAttempt,workerGeneration:dispatch.workerGeneration});
  return 'accepted';
 }
 if(receipt)return 'unknown'; // Conflicting producer is never a safe retry.
 const ref={appId:turn.larkAppId,sessionId:turn.sessionId};
 // Admission is fsynced before worker IPC/fork. Only after old host boot has
 // ended and session restoration completed can absent admission prove no send.
 // A queued/submitting/terminal row is NOT absence, even without an ACK.
 if(restored&&dispatch.bootId!==bootId&&contracts.read(ref)&&contracts.executionsForTurn(ref,turn.turnId).length===0){
  if(!admissionAbsenceAuthoritative){waits.markReconciliation(record.turn,'wake','primary_admission_absence_unproven');return 'unknown';}
  return 'refused';
 }
 return 'unknown';
}

/** One program-rendered exception notice, not a model turn or final delivery.
 * A separate notification ledger key survives restart and never satisfies the
 * original/wake execution's final receipt. */
export async function notifyInternalParentReconciliation(dataDir:string,record:InternalParentWaitRecord,
 send:(content:string,providerUuid?:string)=>Promise<string>):Promise<void>{
 if(!record.reconciliation)return;
 const {TurnSendLedger}=await import('./turn-send-ledger.js');
 const content='这项任务的执行回执暂时无法确认，已暂停可能重复的后续操作并保留原任务。系统会继续核对已有回执；你可以在原话题查询进度或取消。结果未知的写入不会自动重做。';
 const key={...record.turn,turnId:`internal-reconcile:${record.stopRequestId}:${record.reconciliation.stage}`};
 await new TurnSendLedger(dataDir).execute(key,'final',content,uuid=>send(content,uuid),{marker:{deliveryKind:'current_session_send',content,responseKind:'progress',
  targetChatId:record.origin.chatId,targetRootMessageId:record.origin.rootMessageId,attachmentsExpected:0}});
}
