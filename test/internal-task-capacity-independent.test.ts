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
