import './helpers/require-fenced-data-dir.js';
import {afterEach,it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';
import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {internalTaskFingerprint,type InternalTaskEnvelope} from '../src/services/internal-task-protocol.js';
import {openDatabaseSyncOrThrow} from '../src/services/sqlite-compat.js';
import {InternalTaskCapacity} from '../src/services/internal-task-capacity.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function dir(){const d=mkdtempSync(join(tmpdir(),'independent-capacity-'));dirs.push(d);return d;}
function offer(id:string):InternalTaskEnvelope{return{version:1,eventId:`offer-${id}`,kind:'OFFER',taskId:id,parentTaskId:`parent-${id}`,attempt:1,planRevision:1,seq:1,sourceAppId:`source-${id}`,targetAppId:'worker',executionChatId:'group',executionRootId:`root-${id}`,payload:{}};}
function setup(){const root=dir(),worker=new InternalTaskWorkerInbox(root,'worker',{capacity:1});for(const id of ['a','b']){const e=offer(id);worker.acceptControl(e,internalTaskFingerprint(e));}return{root,worker,db:()=>openDatabaseSyncOrThrow(join(root,'internal-task-transport-v1',createHash('sha256').update('worker').digest('hex')+'.sqlite'))};}
it('slot insertion and lease ownership are atomic if controls update fails mid-claim',()=>{
 const f=setup();let db=f.db();db.exec("CREATE TRIGGER reject_start BEFORE UPDATE ON controls WHEN NEW.status='starting' BEGIN SELECT RAISE(ABORT,'lease unavailable'); END");db.close();
 expect(()=>f.worker.claimOffers(1)).toThrow('lease unavailable');expect(f.worker.occupiedSlots()).toBe(0);
 db=f.db();db.exec('DROP TRIGGER reject_start');db.close();
 const restarted=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});expect(restarted.claimOffers(2).map(c=>c.envelope.taskId)).toEqual(['a']);expect(restarted.claimOffers(3)).toEqual([]);
});
it('pending exact native stop remains durable across stale proof and restart, once-only STOPPED and next-source admission',()=>{
 const f=setup(),claim=f.worker.claimOffers(1)[0];f.worker.completeStart(claim);f.worker.bindSlotExecution(claim.sessionId,'turn-a',8);
 let db=f.db();db.exec("CREATE TRIGGER reject_stop BEFORE INSERT ON worker_reports WHEN json_extract(NEW.envelope,'$.kind')='STOPPED' BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END");db.close();
 expect(()=>f.worker.releaseSlot(claim.sessionId,{reason:'native_terminal',workerGeneration:8,turnId:'turn-a'})).toThrow('outbox unavailable');
 expect(()=>f.worker.releaseSlot(claim.sessionId,{reason:'native_terminal',workerGeneration:7,turnId:'turn-a'})).toThrow('stale');
 expect(f.worker.claimOffers(200000)).toEqual([]);expect(f.worker.occupiedSlots()).toBe(1);
 db=f.db();db.exec('DROP TRIGGER reject_stop');db.close();
 const restarted=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});for(let i=0;i<20;i++)restarted.recoverSlotStops();
 expect(restarted.pendingReports().filter(e=>e.kind==='STOPPED')).toHaveLength(1);expect(restarted.claimOffers(200001).map(c=>c.envelope.taskId)).toEqual(['b']);
});
it('real unchanged capacity file inode and mtime stay stable; each parent is read once per transaction not once per child',()=>{
 const root=dir(),runtime=new InternalTaskRuntimeStore(root,'main'),capacity=new InternalTaskCapacity(root,'host');
 for(const parent of ['a','b','c']){runtime.transition({kind:'plan',parentTaskId:parent,planRevision:1,eventId:`plan-${parent}`,tasks:Array.from({length:20},(_,i)=>({taskId:`task-${i}`,operationId:`op-${i}`,dependencies:[],producerId:'worker',inputDigest:'i',contractDigest:'c'}))});capacity.syncParent('main',parent,runtime);}
 const path=join(root,'internal-task-capacity-v1',createHash('sha256').update('host').digest('hex')+'.json');const before=statSync(path,{bigint:true});
 const facts=vi.spyOn(InternalTaskRuntimeStore.prototype,'executionFacts');for(let i=0;i<25;i++)expect(capacity.loads().get('worker')).toBe(60);
 const after=statSync(path,{bigint:true});expect(after.ino).toBe(before.ino);expect(after.mtimeNs).toBe(before.mtimeNs);expect(facts).toHaveBeenCalledTimes(75);
});
it('a late old-generation stop never opens a second physical worker slot',()=>{
 const f=setup(),claim=f.worker.claimOffers(1)[0];f.worker.completeStart(claim);f.worker.bindSlotExecution(claim.sessionId,'turn-new',9);
 try{f.worker.releaseSlot(claim.sessionId,{reason:'native_terminal',workerGeneration:8,turnId:'turn-old'});}catch{/* reject exact stale proof */}
 expect(f.worker.occupiedSlots()).toBe(1);expect(f.worker.claimOffers(1000000)).toEqual([]);expect(f.worker.pendingReports().filter(e=>e.kind==='STOPPED')).toEqual([]);
});

it.each([false, true])('recovers a failed first stop transaction without releasing a new generation (%s)', replaced => {
 const f=setup(), claim=f.worker.claimOffers(1)[0];
 f.worker.completeStart(claim);
 f.worker.bindSlotExecution(claim.sessionId,'turn-a',8);
 let db=f.db();
 db.exec("CREATE TRIGGER fail_first BEFORE INSERT ON worker_slot_stop_pending BEGIN SELECT RAISE(ABORT,'first write failed'); END");
 db.close();
 expect(()=>f.worker.releaseSlot(claim.sessionId,{reason:'native_terminal',workerGeneration:8,turnId:'turn-a'})).toThrow('first write failed');
 expect(f.worker.occupiedSlots()).toBe(1);
 db=f.db();db.exec('DROP TRIGGER fail_first');db.close();
 if(replaced) f.worker.bindSlotExecution(claim.sessionId,'turn-new',9);
 const restarted=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});
 for(let i=0;i<3;i++) restarted.recoverSlotStops();
 expect(restarted.occupiedSlots()).toBe(replaced?1:0);
 expect(restarted.pendingReports().filter(e=>e.kind==='STOPPED')).toHaveLength(replaced?0:1);
 if(replaced) {
  expect(restarted.releaseSlot(claim.sessionId,{reason:'native_terminal',workerGeneration:9,turnId:'turn-new'})).toBe(true);
 }
 expect(restarted.claimOffers(300000).map(c=>c.envelope.taskId)).toEqual(['b']);
});

it('retains a terminal callback before any inbox read and requires fresh host policy',()=>{
 const f=setup(), claim=f.worker.claimOffers(1)[0];
 f.worker.completeStart(claim);f.worker.bindSlotExecution(claim.sessionId,'turn-a',8);
 const db=f.db();
 try{
  db.exec('BEGIN EXCLUSIVE');
  expect(()=>f.worker.observeTerminal(claim.sessionId,'turn-a',8,()=>!!f.worker.sessionOffer(claim.sessionId))).toThrow(/locked|busy/i);
 }finally{db.exec('ROLLBACK');db.close();}
 const restarted=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});
 restarted.recoverSlotStops();
 expect(restarted.occupiedSlots()).toBe(1);
 const policy=vi.fn(()=>true);
 restarted.recoverSlotStops(undefined,policy);
 restarted.recoverSlotStops(undefined,policy);
 expect(policy).toHaveBeenCalledTimes(1);expect(policy).toHaveBeenCalledWith(claim.sessionId,'turn-a',8);
 expect(restarted.occupiedSlots()).toBe(0);
 expect(restarted.pendingReports().filter(e=>e.kind==='STOPPED')).toHaveLength(1);
},20000);
it('rejects an old turn rebinding after a continuation and preserves waiting capacity',()=>{
 const f=setup(), claim=f.worker.claimOffers(1)[0];
 f.worker.completeStart(claim);f.worker.bindSlotExecution(claim.sessionId,'turn-a',8);
 expect(f.worker.observeTerminal(claim.sessionId,'turn-a',8,()=>false)).toBe(false);
 f.worker.bindSlotExecution(claim.sessionId,'turn-b',8);
 expect(()=>f.worker.bindSlotExecution(claim.sessionId,'turn-a',8)).toThrow('stale_internal_slot_executor');
 f.worker.recoverSlotStops(undefined,()=>true);
 expect(f.worker.slotExecution(claim.sessionId)).toEqual({workerGeneration:8,turnId:'turn-b'});
});

it.each(['bind','legacy','native-first'] as const)('reconciles an overtaken no-start intent (%s)', order=>{
 const f=setup(), claim=f.worker.claimOffers(1)[0], sid=claim.sessionId;
 const cancel={...claim.envelope,eventId:'cancel',kind:'CANCEL' as const};
 f.worker.acceptControl(cancel,internalTaskFingerprint(cancel));
 const noStart={reason:'never_started' as const,workerGeneration:null,turnId:null};
 const db=f.db();
 try{
  db.exec("CREATE TRIGGER delay_finish BEFORE INSERT ON worker_stopped BEGIN SELECT RAISE(ABORT,'finish delayed'); END");
  expect(()=>f.worker.releaseSlot(sid,noStart)).toThrow('finish delayed');
  db.exec('DROP TRIGGER delay_finish');
  if(order==='bind'){
   const count=()=>db.prepare('SELECT count(*) AS n FROM worker_slot_stop_pending WHERE session_id=?').get(sid);
   db.exec("CREATE TRIGGER reject_bind BEFORE UPDATE ON worker_slots BEGIN SELECT RAISE(ABORT,'bind failed'); END");
   expect(()=>f.worker.bindSlotExecution(sid,'turn-a',1)).toThrow('bind failed');
   expect(count()).toMatchObject({n:1});
   db.exec('DROP TRIGGER reject_bind');
   f.worker.bindSlotExecution(sid,'turn-a',1);
   expect(count()).toMatchObject({n:0});
  }
  else db.prepare('UPDATE worker_slots SET worker_generation=1,turn_id=? WHERE session_id=?').run('turn-a',sid);
 }finally{db.close();}
 const restored=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});
 if(order!=='native-first')restored.recoverSlotStops();
 expect(restored.occupiedSlots()).toBe(1);
 expect(restored.pendingReports().some(e=>e.kind==='STOPPED')).toBe(false);
 expect(()=>restored.releaseSlot(sid,{reason:'native_close',workerGeneration:2,turnId:'turn-a'})).toThrow('stale');
 const exact={reason:'native_close' as const,workerGeneration:1,turnId:'turn-a'};
 expect(restored.releaseSlot(sid,exact)).toBe(true);
 restored.recoverSlotStops();
 expect(restored.pendingReports().filter(e=>e.kind==='STOPPED').map(e=>e.payload)).toEqual([exact]);
 expect(restored.occupiedSlots()).toBe(0);
});

it.each(['early','late','restart'] as const)('settles %s cancellation without rebinding or swallowing queued reports',order=>{
 const f=setup(),claim=f.worker.claimOffers(1)[0],id=claim.sessionId;
 f.worker.completeStart(claim);
 f.worker.bindSlotExecution(id,'turn-a',8);
 f.worker.queueReport(id,'RESULT',{outcome:'completed',evidence:['done'],sideEffect:'none',output:'ok'});
 const cancel={...claim.envelope,eventId:'cancel',kind:'CANCEL' as const};
 const request=()=>f.worker.acceptControl(cancel,internalTaskFingerprint(cancel));
 if(order!=='late')request();
 expect(f.worker.settleStoppedCancellation(id)).toBe(false);
 if(order==='restart'){
  const db=f.db();
  try{
   db.exec("CREATE TRIGGER reject_stop BEFORE INSERT ON worker_stopped BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END");
   expect(()=>f.worker.releaseSlot(id,{reason:'native_terminal',workerGeneration:8,turnId:'turn-a'})).toThrow('outbox unavailable');
   db.exec('DROP TRIGGER reject_stop');
  }finally{db.close();}
 }else f.worker.releaseSlot(id,{reason:'native_terminal',workerGeneration:8,turnId:'turn-a'});
 if(order==='late')request();
 const next=new InternalTaskWorkerInbox(f.root,'worker',{capacity:1});
 next.recoverSlotStops();
 expect(next.settleStoppedCancellation(id)).toBe(true);
 next.recoverActiveIndexes();
 expect(next.pendingCancelledSessions()).toEqual([]);
 expect(next.pendingReports().map(e=>e.kind)).toEqual(expect.arrayContaining(['RESULT','STOPPED']));
 expect(next.claimOffers().map(e=>e.envelope.taskId)).toEqual(['b']);
});
