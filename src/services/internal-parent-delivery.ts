import { InternalParentWaitStore } from '../core/internal-parent-wait.js';
import { TurnSendLedger } from './turn-send-ledger.js';
import { ReplyDeliveryStore } from './reply-delivery-store.js';

/** Reconcile only proven provider finals AND their attachment index. The send
 * ledger is written after the primary, before separate attachments complete. Transport/native completion alone cannot discharge the user's reply. */
export function reconcileInternalParentDeliveries(dataDir: string, appId: string,
  onError: (error: unknown) => void = () => {}): number {
  const waits = new InternalParentWaitStore(dataDir), ledger = new TurnSendLedger(dataDir);
  let completed = 0;
  const records=waits.listActive((_path,error)=>onError(error));
  // A new owner whose park was refused continues in its ordinary user turn.
  // Its real final can settle inherited duties without reactivating old waits.
  for(const record of [...records]){try{const head=waits.currentOwner(record);if(head&&!records.some(r=>JSON.stringify(r.turn)===JSON.stringify(head.turn)))records.push(head);}catch(error){onError(error);}}
  for (const record of records) {
    if (record.turn.larkAppId !== appId) continue;
    const family=records.filter(r=>r.turn.larkAppId===appId && r.parentTaskId===record.parentTaskId
      && r.origin.sourceMessageId===record.origin.sourceMessageId
      && r.origin.chatId===record.origin.chatId && r.origin.rootMessageId===record.origin.rootMessageId
      && r.origin.requesterOpenId===record.origin.requesterOpenId && r.origin.authContextRef===record.origin.authContextRef
      && !['aborted','delivered'].includes(r.phase));
    // Reparking transfers the same original obligation to the next native
    // execution. An old wake's late final cannot settle newer work.
    try{if(!waits.isCurrentWakeOwner(record.turn))continue;}catch(error){onError(error);continue;}
    const target = record.phase === 'aborted' ? record.turn : record.phase === 'cancelled_waiting_delivery' ? record.cancellation?.turn
      : record.phase === 'resumed' && record.wake?.execution ? { larkAppId: appId, sessionId: record.wake.execution.sessionId,
        turnId: record.wake.stableTurnId, dispatchAttempt: record.wake.execution.dispatchAttempt } : undefined;
    if (!target) continue;
    try {
      const final = ledger.readFinalForAttempt(target);
      const marker = final?.marker;
      if (!final || !marker || marker.responseKind !== 'final'
        || marker.targetChatId !== record.origin.chatId || marker.targetRootMessageId !== record.origin.rootMessageId) continue;
      const expected = marker.attachmentsExpected;
      if (!Number.isSafeInteger(expected) || expected! < 0) continue;
      if (expected! > 0) {
        const attachments = new ReplyDeliveryStore(dataDir).read(appId, final.messageId, record.origin.chatId)?.attachments;
        if (!attachments || attachments.length !== expected || attachments.some(a => a.status !== 'sent' || !a.messageId)
          || new Set(attachments.map(a => a.messageId)).size !== expected) continue;
      }
      for(const member of family){
        if(member.origin.chatId!==record.origin.chatId || member.origin.rootMessageId!==record.origin.rootMessageId)continue;
        waits.markDelivered(member.turn, { chatId: marker.targetChatId, rootMessageId: marker.targetRootMessageId, messageId: final.messageId }, final.deliveredAtMs);
        completed++;
      }
    } catch (error) { onError(error); }
  }
  return completed;
}
