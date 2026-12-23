import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalParentWaitStore, type InternalWaitRequest } from '../src/core/internal-parent-wait.js';
import { reconcileInternalParentDeliveries } from '../src/services/internal-parent-delivery.js';
import { TurnSendLedger, type TurnSendLedgerMarkerInput } from '../src/services/turn-send-ledger.js';
import { ReplyDeliveryStore } from '../src/services/reply-delivery-store.js';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-final-')); dirs.push(dir);
  const waits = new InternalParentWaitStore(dir), ledger = new TurnSendLedger(dir);
  const request: InternalWaitRequest = { parentTaskId: 'parent', planRevision: 1,
    turn: { larkAppId: 'cli_main', sessionId: 'original', turnId: 'om_request', dispatchAttempt: 1 },
    origin: { chatId: 'oc_origin', rootMessageId: 'om_root', sourceMessageId: 'om_request', requesterOpenId: 'ou_requester', authContextRef: 'host-ref' },
    execution: { workerGeneration: 1, nativeSessionId: 'native', nativeTurnId: 'turn', runtimeBindingId: 'binding' } };
  waits.prepare(request); waits.confirmTerminal(request.turn, request.execution);
  const wake = waits.queueWake(request.turn, 'review').wake!;
  waits.claimWake(request.turn, wake.stableTurnId);
  const execution = { sessionId: 'cold-resumed', workerGeneration: 2, dispatchAttempt: 3 };
  waits.recordWakeAcceptance(request.turn, wake.stableTurnId, execution);
  const key = { larkAppId: 'cli_main', sessionId: execution.sessionId, turnId: wake.stableTurnId, dispatchAttempt: 3 };
  const marker: TurnSendLedgerMarkerInput = { deliveryKind: 'text', content: 'answer', responseKind: 'final',
    targetChatId: 'oc_origin', targetRootMessageId: 'om_root', attachmentsExpected: 0 };
  return { dir, waits, ledger, request, key, marker };
}
describe('internal original-entry complete delivery', () => {
  it('uses actual cold wake session and exact final receipt; recovery is idempotent', async () => {
    const f = fixture();
    await f.ledger.execute(f.key, 'final', 'answer', async () => 'om_final', { marker: f.marker });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_other')).toBe(0);
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(1);
    expect(new InternalParentWaitStore(f.dir).read(f.request.turn)?.delivery?.messageId).toBe('om_final');
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0);
  });
  it.each(['wrong_chat', 'wrong_root', 'wrong_attempt', 'progress', 'unknown_attachments'] as const)('does not discharge for %s', async scenario => {
    const f = fixture();
    const marker = { ...f.marker };
    if (scenario === 'wrong_chat') marker.targetChatId = 'oc_internal';
    if (scenario === 'wrong_root') marker.targetRootMessageId = 'om_internal';
    if (scenario === 'progress') marker.responseKind = 'progress';
    if (scenario === 'unknown_attachments') delete marker.attachmentsExpected;
    await f.ledger.execute({ ...f.key, dispatchAttempt: scenario === 'wrong_attempt' ? 1 : 3 }, scenario === 'progress' ? 'progress' : 'final', 'answer', async () => 'om_final', { marker });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0);
    expect(f.waits.ownsDelivery(f.request.turn)).toBe(true);
  });
  it('primary final is insufficient until every attachment has an independent actual receipt', async () => {
    const f = fixture();
    await f.ledger.execute(f.key, 'final', 'answer + two files', async () => 'om_final', { marker: { ...f.marker, attachmentsExpected: 2 } });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0); // crash before begin
    const files = new ReplyDeliveryStore(f.dir);
    const id = files.begin('cli_main', 'om_final', 'oc_origin', [{ path: '/tmp/a', type: 'file' }, { path: '/tmp/b', type: 'file' }]);
    files.record('cli_main', 'om_final', 'oc_origin', id, 0, { messageId: 'om_file_a' });
    files.record('cli_main', 'om_final', 'oc_origin', id, 1, { failed: true });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0);
    files.record('cli_main', 'om_final', 'oc_origin', id, 1, { messageId: 'om_file_b' });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(1);
  });
  it('a single attachment receipt cannot discharge two requested files', async () => {
    const f = fixture();
    await f.ledger.execute(f.key, 'final', 'answer', async () => 'om_final', { marker: { ...f.marker, attachmentsExpected: 2 } });
    const files = new ReplyDeliveryStore(f.dir);
    const id = files.begin('cli_main', 'om_final', 'oc_origin', [{ path: '/tmp/a', type: 'file' }, { path: '/tmp/b', type: 'file' }]);
    files.record('cli_main', 'om_final', 'oc_origin', id, 0, { messageId: 'om_same' });
    files.record('cli_main', 'om_final', 'oc_origin', id, 1, { messageId: 'om_same' });
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0);
  });
  it('unknown provider acceptance retains obligation across restart', async () => {
    const f = fixture();
    await expect(f.ledger.execute(f.key, 'final', 'answer', async () => { throw new Error('response lost'); }, { marker: f.marker })).rejects.toThrow();
    expect(reconcileInternalParentDeliveries(f.dir, 'cli_main')).toBe(0);
    expect(new InternalParentWaitStore(f.dir).ownsDelivery(f.request.turn)).toBe(true);
  });
  it('cancel releases wait model guards but requires the exact cancellation final before discharging responsibility', async()=>{
    const f=fixture(),cancel={larkAppId:'cli_main',sessionId:'original',turnId:'om_cancel',dispatchAttempt:4};
    f.waits.markCancelled(f.request.turn,{turn:cancel,workerGeneration:3});
    expect(f.waits.sessionWaiting('cli_main','original')).toBe(false);
    expect(f.waits.ownsDelivery(f.request.turn)).toBe(true);
    expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
    await f.ledger.execute(f.key,'final','late old answer',async()=> 'om_old_final',{marker:f.marker});
    expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
    await f.ledger.execute(cancel,'final','cancel acknowledged',async()=> 'om_cancel_final',{marker:f.marker});
    expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(1);
    expect(f.waits.ownsDelivery(f.request.turn)).toBe(false);
  });
  it('crash after runtime cancellation without a known delivery turn preserves obligation without waking the model',async()=>{
    const f=fixture();f.waits.markCancelled(f.request.turn);
    const restarted=new InternalParentWaitStore(f.dir);
    expect(restarted.read(f.request.turn)?.phase).toBe('cancelled_waiting_delivery');
    expect(restarted.ownsDelivery(f.request.turn)).toBe(true);
    expect(restarted.sessionWaiting('cli_main','original')).toBe(false);
    restarted.queueWake(f.request.turn,'late_result');
    expect(restarted.read(f.request.turn)?.phase).toBe('cancelled_waiting_delivery');
    expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
  });

  it('a final from an older cancellation executor attempt cannot satisfy the new cancellation delivery',async()=>{
    const f=fixture(),cancel={larkAppId:'cli_main',sessionId:'original',turnId:'om_cancel',dispatchAttempt:4};
    f.waits.markCancelled(f.request.turn,{turn:cancel,workerGeneration:3});
    await f.ledger.execute({...cancel,dispatchAttempt:3},'final','wrong attempt',async()=> 'om_wrong_final',{marker:f.marker});
    expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
    expect(f.waits.ownsDelivery(f.request.turn)).toBe(true);
  });

});
it('repark transfers original delivery duty; an old wake final cannot settle the new wait', async () => {
 const f=fixture(), old=f.waits.read(f.request.turn)!;
 const next={...f.request, turn:{larkAppId:'cli_main',sessionId:f.key.sessionId,turnId:f.key.turnId,dispatchAttempt:f.key.dispatchAttempt},
   execution:{...f.request.execution,workerGeneration:2,nativeTurnId:'native-next'}};
 f.waits.prepare(next,old.preparedAt+1); f.waits.confirmTerminal(next.turn,next.execution);
 await f.ledger.execute(f.key,'final','stale answer',async()=>'om_old',{marker:f.marker});
 expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
 const wake=f.waits.queueWake(next.turn,'review-next').wake!;f.waits.claimWake(next.turn,wake.stableTurnId);
 f.waits.recordWakeAcceptance(next.turn,wake.stableTurnId,{sessionId:'new-resumed',dispatchAttempt:4,workerGeneration:3});
 await f.ledger.execute({larkAppId:'cli_main',sessionId:'new-resumed',turnId:wake.stableTurnId,dispatchAttempt:4},'final','current answer',async()=>'om_current',{marker:f.marker});
 expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(2);
 expect(f.waits.ownsDelivery(f.request.turn)).toBe(false);expect(f.waits.ownsDelivery(next.turn)).toBe(false);
 expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(0);
});

it.each(['parentTaskId','sourceMessageId','chatId','rootMessageId','requesterOpenId','authContextRef'] as const)('a newer independent %s obligation cannot suppress or be discharged by another final', async field => {
 const f=fixture(), original=f.waits.read(f.request.turn)!;
 const other={...structuredClone(f.request),turn:{...f.request.turn,turnId:'independent-turn'},execution:{...f.request.execution,nativeTurnId:'independent-native'}};
 if(field==='parentTaskId')other.parentTaskId='different-parent';else other.origin[field]='different-value';
 f.waits.prepare(other,original.preparedAt+1);f.waits.confirmTerminal(other.turn,other.execution);
 await f.ledger.execute(f.key,'final','original answer',async()=>'original-final',{marker:f.marker});
 expect(reconcileInternalParentDeliveries(f.dir,'cli_main')).toBe(1);
 expect(f.waits.ownsDelivery(f.request.turn)).toBe(false);
 expect(f.waits.ownsDelivery(other.turn)).toBe(true);
});
