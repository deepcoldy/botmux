import { recordInternalNativeClose } from '../src/core/internal-task-native-close.js';
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {openDatabaseSyncOrThrow} from '../src/services/sqlite-compat.js';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {internalTaskFingerprint,type InternalTaskEnvelope} from '../src/services/internal-task-protocol.js';
import {validateInternalWorkerReport,isInternalWorkerNativeStopProof,reconcileInternalWorkerCancellation} from '../src/services/internal-task-worker-runtime.js';
const dirs:string[]=[];function dir(){const p=mkdtempSync(join(tmpdir(),'worker-capacity-'));dirs.push(p);return p;}
afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function offer(id:string,source='main'):InternalTaskEnvelope{return{version:1,eventId:`offer-${id}`,kind:'OFFER',taskId:id,parentTaskId:`p-${id}`,attempt:1,planRevision:1,seq:1,sourceAppId:source,targetAppId:'worker',executionChatId:'group',executionRootId:`root-${id}`,payload:{}};}
function admit(w:InternalTaskWorkerInbox,e:InternalTaskEnvelope){expect(w.acceptControl(e,internalTaskFingerprint(e))).toBe('processed');}
it('two independent sources cannot exceed the configured target capacity across store instances',()=>{
 const root=dir(),one=new InternalTaskWorkerInbox(root,'worker',{capacity:1}),two=new InternalTaskWorkerInbox(root,'worker',{capacity:1});
 admit(one,offer('a','main-a'));admit(two,offer('b','main-b'));const a=one.claimOffers(1000);expect(a).toHaveLength(1);
 expect(two.claimOffers(1001)).toEqual([]);expect(two.occupiedSlots()).toBe(1);
 one.completeStart(a[0]);one.bindSlotExecution(a[0].sessionId,a[0].envelope.eventId,3);
 one.queueReport(a[0].sessionId,'RESULT',{outcome:'completed',sideEffect:'none',evidence:['result is not a stop receipt'],output:'done'});
 expect(two.claimOffers(2000)).toEqual([]);expect(two.occupiedSlots()).toBe(1);
 expect(()=>two.releaseSlot(a[0].sessionId,{reason:'native_terminal',workerGeneration:2,turnId:a[0].envelope.eventId})).toThrow('stale');
 expect(one.releaseSlot(a[0].sessionId,{reason:'native_terminal',workerGeneration:3,turnId:a[0].envelope.eventId})).toBe(true);
 expect(two.claimOffers(2001).map(c=>c.envelope.taskId)).toEqual(['b']);
 expect(one.pendingReports().find(e=>e.kind==='STOPPED')).toMatchObject({taskId:'a',targetAppId:'main-a',payload:{reason:'native_terminal',workerGeneration:3}});
 expect(one.releaseSlot(a[0].sessionId,{reason:'native_terminal',workerGeneration:3,turnId:a[0].envelope.eventId})).toBe(false);
});
it('CANCEL, supervisor exit and unknown RESULT do not release a slot before proven native terminal',()=>{
 const root=dir(),w=new InternalTaskWorkerInbox(root,'worker',{capacity:1});admit(w,offer('a'));admit(w,offer('b'));const a=w.claimOffers(0)[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,1);
 admit(w,{...a.envelope,eventId:'cancel-a',kind:'CANCEL'});w.cancellationHandled(a.sessionId);w.queueUnknownExecution(a.sessionId);
 const restored=new InternalTaskWorkerInbox(root,'worker',{capacity:1});restored.recoverActiveIndexes();expect(restored.occupiedSlots()).toBe(1);expect(restored.claimOffers()).toEqual([]);
 expect(()=>restored.releaseSlot(a.sessionId,{reason:'never_started',workerGeneration:null,turnId:null})).toThrow('may_have_started');
 expect(()=>restored.releaseSlot(a.sessionId,{reason:'worker_exit',workerGeneration:1,turnId:a.envelope.eventId} as any)).toThrow('invalid_internal_slot_stop_proof');
 expect(restored.occupiedSlots()).toBe(1);
 restored.releaseSlot(a.sessionId,{reason:'native_terminal',workerGeneration:1,turnId:a.envelope.eventId});expect(restored.claimOffers().map(c=>c.envelope.taskId)).toEqual(['b']);
 expect(restored.pendingReports().filter(e=>e.kind==='RESULT').every(e=>e.payload.sideEffect==='unknown')).toBe(true);
});
it('restarted lease reclaim preserves its own slot and cannot admit another task alongside it',()=>{
 const root=dir(),w=new InternalTaskWorkerInbox(root,'worker',{capacity:1});admit(w,offer('a'));admit(w,offer('b'));
 const first=w.claimOffers(0)[0],restored=new InternalTaskWorkerInbox(root,'worker',{capacity:1});
 const second=restored.claimOffers(120001);expect(second).toHaveLength(1);expect(second[0].sessionId).toBe(first.sessionId);expect(w.completeStart(first)).toBe(false);
 expect(restored.completeStart(second[0])).toBe(true);expect(restored.claimOffers(999999)).toEqual([]);expect(restored.occupiedSlots()).toBe(1);
});
it('a cancelled never-started reservation releases only with an explicit host no-start proof',()=>{
 const w=new InternalTaskWorkerInbox(dir(),'worker',{capacity:1});admit(w,offer('a'));admit(w,offer('b'));const a=w.claimOffers(0)[0];
 expect(()=>w.releaseSlot(a.sessionId,{reason:'never_started',workerGeneration:null,turnId:null})).toThrow('may_have_started');
 admit(w,{...a.envelope,eventId:'cancel-a',kind:'CANCEL'});w.releaseSlot(a.sessionId,{reason:'never_started',workerGeneration:null,turnId:null});
 expect(w.claimOffers(1).map(c=>c.envelope.taskId)).toEqual(['b']);
});
it('capacity two admits exactly two slots and worker report API cannot forge host STOPPED',()=>{
 const w=new InternalTaskWorkerInbox(dir(),'worker',{capacity:2});for(const id of ['a','b','c'])admit(w,offer(id));
 expect(w.claimOffers()).toHaveLength(2);expect(w.claimOffers()).toEqual([]);
 expect(()=>validateInternalWorkerReport({kind:'STOPPED',reason:'native_terminal'})).toThrow('invalid_internal_worker_report');
});
it('CANCEL before OFFER emits durable no-start proof even when no session was ever reserved',()=>{
 const root=dir(),w=new InternalTaskWorkerInbox(root,'worker');const a=offer('a');admit(w,{...a,eventId:'cancel-first',kind:'CANCEL'});
 const stop=w.pendingReports().find(r=>r.kind==='STOPPED')!;expect(stop).toMatchObject({taskId:'a',payload:{reason:'never_started',workerGeneration:null,turnId:null}});
 admit(w,a);expect(w.claimOffers()).toEqual([]);expect(w.occupiedSlots()).toBe(0);
 const restored=new InternalTaskWorkerInbox(root,'worker');expect(restored.pendingReports().filter(r=>r.kind==='STOPPED')).toEqual([stop]);
});

it('persistent native execution surviving supervisor exit never supplies a stop proof',()=>{
 const w=new InternalTaskWorkerInbox(dir(),'worker');admit(w,offer('persistent'));admit(w,offer('queued'));const a=w.claimOffers()[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,1);
 // tmux/relay/remote native session may outlive its supervising worker process.
 const native={running:true};const supervisor={exited:true};expect(supervisor.exited&&native.running).toBe(true);
 expect(()=>w.releaseSlot(a.sessionId,{reason:'worker_exit',workerGeneration:1,turnId:a.envelope.eventId} as any)).toThrow();
 for(const terminal of [{status:'ambiguous'},{status:'cancelled'},{status:'failed'},{status:'completed',backgroundTasks:1},{status:'completed',authorityHeldForBackground:true}])expect(isInternalWorkerNativeStopProof(terminal)).toBe(false);
 expect(w.claimOffers()).toEqual([]);expect(w.pendingReports().some(r=>r.kind==='STOPPED')).toBe(false);
 native.running=false;expect(isInternalWorkerNativeStopProof({status:'completed',backgroundTasks:0})).toBe(true);
 w.releaseSlot(a.sessionId,{reason:'native_terminal',workerGeneration:1,turnId:a.envelope.eventId});expect(w.claimOffers()).toHaveLength(1);
});
it('a verified native stop survives failed STOPPED enqueue and restart without prematurely freeing capacity',()=>{
 const root=dir(),w=new InternalTaskWorkerInbox(root,'worker');admit(w,offer('a'));admit(w,offer('b'));const a=w.claimOffers()[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,2);
 const dbpath=join(root,'internal-task-transport-v1',`${createHash('sha256').update('worker').digest('hex')}.sqlite`);const db=openDatabaseSyncOrThrow(dbpath);
 try{db.exec("CREATE TRIGGER fail_stop BEFORE INSERT ON worker_reports WHEN json_extract(NEW.envelope,'$.kind')='STOPPED' BEGIN SELECT RAISE(ABORT,'stop disk failure'); END");}finally{db.close();}
 expect(()=>w.releaseSlot(a.sessionId,{reason:'native_terminal',workerGeneration:2,turnId:a.envelope.eventId})).toThrow('stop disk failure');expect(w.occupiedSlots()).toBe(1);expect(w.claimOffers()).toEqual([]);
 const repair=openDatabaseSyncOrThrow(dbpath);try{expect(repair.prepare('SELECT COUNT(*) AS n FROM worker_slot_stop_pending').get()).toMatchObject({n:1});repair.exec('DROP TRIGGER fail_stop');}finally{repair.close();}
 const restored=new InternalTaskWorkerInbox(root,'worker');restored.recoverSlotStops();expect(restored.occupiedSlots()).toBe(0);expect(restored.pendingReports().filter(r=>r.kind==='STOPPED')).toHaveLength(1);expect(restored.claimOffers().map(c=>c.envelope.taskId)).toEqual(['b']);
});

it('an unbound reserved slot cannot be freed by an unrelated native completion',()=>{
 const w=new InternalTaskWorkerInbox(dir(),'worker');admit(w,offer('a'));admit(w,offer('b'));const a=w.claimOffers()[0];
 expect(()=>w.releaseSlot(a.sessionId,{reason:'native_terminal',workerGeneration:1,turnId:a.envelope.eventId})).toThrow('stale_internal_slot_stop');
 expect(w.occupiedSlots()).toBe(1);expect(w.claimOffers()).toEqual([]);expect(w.pendingReports().some(e=>e.kind==='STOPPED')).toBe(false);
});

it('native close ACK alone leaves durable reconciliation; restart/readback recovers without reexecuting work',async()=>{
 const root=dir(),w=new InternalTaskWorkerInbox(root,'worker');admit(w,offer('a'));admit(w,offer('b'));const a=w.claimOffers()[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,1);
 admit(w,{...a.envelope,eventId:'cancel',kind:'CANCEL'});
 expect(await reconcileInternalWorkerCancellation(w,a.sessionId,async()=>({ok:true,outcome:'closed'}),1000)).toBe('reconcile');
 expect(w.occupiedSlots()).toBe(1);expect(w.pendingCancelledSessions(1001)).toEqual([]);expect(w.claimOffers()).toEqual([]);
 expect(w.cancellationReconciliation(a.sessionId)).toMatchObject({reason:'native_close_unconfirmed'});
 const restored=new InternalTaskWorkerInbox(root,'worker'),retryAt=restored.cancellationReconciliation(a.sessionId)!.nextAt;
 expect(restored.pendingCancelledSessions(retryAt)).toEqual([a.sessionId]);
 expect(await reconcileInternalWorkerCancellation(restored,a.sessionId,async proof=>{proof();return{ok:true,outcome:'closed'};},retryAt)).toBe('reconcile');
 expect(restored.occupiedSlots()).toBe(1);
 const slot=restored.slotExecution(a.sessionId)!;
 const next=restored.cancellationReconciliation(a.sessionId)!.nextAt;
 expect(await reconcileInternalWorkerCancellation(restored,a.sessionId,async proof=>{
   recordInternalNativeClose(root,'worker',a.sessionId,{eventId:a.envelope.eventId,workerGeneration:slot.workerGeneration!,turnId:slot.turnId!});
   proof();return{ok:true,outcome:'closed'};
 },next)).toBe('stopped');
 expect(restored.occupiedSlots()).toBe(0);expect(restored.pendingCancelledSessions()).toEqual([]);expect(restored.pendingReports().filter(e=>e.kind==='STOPPED')).toHaveLength(1);
 expect(restored.pendingReports().find(e=>e.kind==='STOPPED')?.payload.reason).toBe('native_close');expect(restored.claimOffers().map(c=>c.envelope.taskId)).toEqual(['b']);
});
it('residual close and a late close of an obsolete generation never release the current slot',async()=>{
 const w=new InternalTaskWorkerInbox(dir(),'worker');admit(w,offer('a'));const a=w.claimOffers()[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,1);admit(w,{...a.envelope,eventId:'cancel',kind:'CANCEL'});
 expect(await reconcileInternalWorkerCancellation(w,a.sessionId,async proof=>{proof();return{ok:true,outcome:'closed_with_residual'};})).toBe('reconcile');
 expect(await reconcileInternalWorkerCancellation(w,a.sessionId,async proof=>{w.bindSlotExecution(a.sessionId,'replacement-turn',2);proof();return{ok:true,outcome:'closed'};})).toBe('reconcile');
 expect(w.occupiedSlots()).toBe(1);expect(w.pendingReports().some(e=>e.kind==='STOPPED')).toBe(false);
});

it('a hanging native close is bounded and a late callback cannot release the held slot',async()=>{
 vi.useFakeTimers();try{
  const w=new InternalTaskWorkerInbox(dir(),'worker');admit(w,offer('a'));const a=w.claimOffers()[0];w.completeStart(a);w.bindSlotExecution(a.sessionId,a.envelope.eventId,1);admit(w,{...a.envelope,eventId:'cancel',kind:'CANCEL'});
  let late!:()=>void;const pending=reconcileInternalWorkerCancellation(w,a.sessionId,proof=>{late=proof;return new Promise(()=>{});},1000,100);
  await vi.advanceTimersByTimeAsync(101);expect(await pending).toBe('reconcile');late();
  expect(w.occupiedSlots()).toBe(1);expect(w.cancellationReconciliation(a.sessionId)?.reason).toBe('native_close_unconfirmed');
 }finally{vi.useRealTimers();}
});
