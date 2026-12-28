import {afterEach,describe,it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';
import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {internalTaskFingerprint,type InternalTaskEnvelope} from '../src/services/internal-task-protocol.js';
import {openDatabaseSyncOrThrow} from '../src/services/sqlite-compat.js';
import {InternalAgentRegistry} from '../src/services/internal-agent-registry.js';
import {InternalTaskCapacity} from '../src/services/internal-task-capacity.js';
import {InternalTaskOutbox} from '../src/services/internal-task-outbox.js';
import {InternalParentWaitStore} from '../src/core/internal-parent-wait.js';
const dirs:string[]=[];const stops:Array<()=>void>=[];afterEach(()=>{stops.splice(0).forEach(f=>f());vi.useRealTimers();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function fixture(capacity=1){const dir=mkdtempSync(join(tmpdir(),'internal-perf-attack-'));dirs.push(dir);const inbox=new InternalTaskWorkerInbox(dir,'worker',{capacity});
 const offer:InternalTaskEnvelope={version:1,eventId:'offer',kind:'OFFER',sourceAppId:'main',targetAppId:'worker',parentTaskId:'p',taskId:'t',planRevision:1,attempt:1,seq:1,executionChatId:'c',executionRootId:'r',payload:{identityMode:'independent_remote'}};
 inbox.acceptControl(offer,internalTaskFingerprint(offer));const claim=inbox.claimOffers()[0];
 const db=()=>openDatabaseSyncOrThrow(join(dir,'internal-task-transport-v1',`${hash('worker')}.sqlite`));return{dir,inbox,offer,claim,db};}
describe('independent active-index transaction attacks',()=>{
 it('active-index write failure cannot commit started control or orphan a live execution',()=>{
  const f=fixture(),db=f.db();try{db.exec("CREATE TRIGGER fail_active BEFORE INSERT ON worker_active BEGIN SELECT RAISE(ABORT,'active disk failure'); END");}finally{db.close();}
  expect(()=>f.inbox.completeStart(f.claim)).toThrow(/active disk failure/);
  const read=f.db();try{expect(read.prepare('SELECT status,token FROM controls WHERE id=?').get(f.claim.id)).toMatchObject({status:'starting',token:f.claim.token});read.exec('DROP TRIGGER fail_active');}finally{read.close();}
  expect(new InternalTaskWorkerInbox(f.dir,'worker').completeStart(f.claim)).toBe(true);expect(f.inbox.startedExecutions()).toHaveLength(1);
 });
 it('terminal-index failure rolls back the RESULT and preserves active work; late result does not resurrect after cancel',()=>{
  const f=fixture();f.inbox.completeStart(f.claim);const db=f.db();try{db.exec("CREATE TRIGGER fail_terminal BEFORE INSERT ON worker_terminal BEGIN SELECT RAISE(ABORT,'terminal disk failure'); END");}finally{db.close();}
  const result={outcome:'completed',evidence:['receipt'],output:'done',sideEffect:'none'};
  expect(()=>f.inbox.queueReport(f.claim.sessionId,'RESULT',result)).toThrow(/terminal disk failure/);expect(f.inbox.hasReport(f.claim.sessionId,'RESULT')).toBe(false);expect(f.inbox.startedExecutions()).toHaveLength(1);
  const d=f.db();try{d.exec('DROP TRIGGER fail_terminal');}finally{d.close();}
  const cancel={...f.offer,kind:'CANCEL' as const,eventId:'cancel',seq:2};f.inbox.acceptControl(cancel,internalTaskFingerprint(cancel));
  f.inbox.queueReport(f.claim.sessionId,'RESULT',result);expect(f.inbox.isCancelled(f.claim.sessionId)).toBe(true);expect(f.inbox.startedExecutions()).toEqual([]);
  const reopened=new InternalTaskWorkerInbox(f.dir,'worker');reopened.recoverActiveIndexes();expect(reopened.startedExecutions()).toEqual([]);expect(reopened.pendingReports().filter(r=>r.kind==='RESULT')).toHaveLength(1);
 });
 it('cancel-index failure rolls back tombstone and event receipt, so exact replay can finish cancellation',()=>{
  const f=fixture();f.inbox.completeStart(f.claim);const db=f.db();try{db.exec("CREATE TRIGGER fail_cancel BEFORE DELETE ON worker_active BEGIN SELECT RAISE(ABORT,'cancel disk failure'); END");}finally{db.close();}
  const cancel={...f.offer,kind:'CANCEL' as const,eventId:'cancel',seq:2},fingerprint=internalTaskFingerprint(cancel);
  expect(()=>f.inbox.acceptControl(cancel,fingerprint)).toThrow(/cancel disk failure/);expect(f.inbox.isCancelled(f.claim.sessionId)).toBe(false);expect(f.inbox.hasProcessedControl(cancel,fingerprint)).toBe(false);
  const d=f.db();try{d.exec('DROP TRIGGER fail_cancel');}finally{d.close();}
  expect(f.inbox.acceptControl(cancel,fingerprint)).toBe('processed');expect(f.inbox.pendingCancelledSessions()).toEqual([f.claim.sessionId]);
 });
 it('migration reconstructs terminal and active indices from durable report facts without replaying work',()=>{
  const f=fixture();f.inbox.completeStart(f.claim);f.inbox.queueReport(f.claim.sessionId,'RESULT',{outcome:'completed',evidence:['done'],output:null,sideEffect:'none'});
  const db=f.db();try{db.exec("DELETE FROM worker_terminal; DELETE FROM worker_usage_pending; DELETE FROM transport_migrations; INSERT OR IGNORE INTO worker_active SELECT session_id FROM controls;");}finally{db.close();}
  const recovered=new InternalTaskWorkerInbox(f.dir,'worker');recovered.recoverActiveIndexes();expect(recovered.startedExecutions()).toEqual([]);expect(recovered.dueUsageSessions()).toEqual([f.claim.sessionId]);expect(recovered.hasReport(f.claim.sessionId,'RESULT')).toBe(true);
 });
 it('an outbox notification during await is not overwritten by deadline recomputation or delayed to recovery scan',async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);let notify!:(id:string)=>void,release!:()=>void;
  const actions:any[]=[{id:'a',kind:'wake_review',parentTaskId:'p',planRevision:1}],delivered:string[]=[];
  const runtime={onReady:(fn:any)=>{notify=fn;return()=>{};},listReadyParents:vi.fn(()=>[{parentTaskId:'p'}]),nextMaintenanceAt:()=>actions.length?Date.now():undefined,
   expireExecutions:()=>{},pendingOutboxActions:()=>[...actions],markActionDelivered:(_p:string,id:string)=>{actions.splice(actions.findIndex(a=>a.id===id),1);delivered.push(id);}};
  const wake=vi.fn().mockImplementationOnce(()=>new Promise<void>(r=>release=r)).mockResolvedValue(undefined);
  const control={registry:new InternalAgentRegistry([],{hostId:'host',isLocalApp:()=>false}),capacity:new InternalTaskCapacity(fixture().dir,'host')};
  const driver=new InternalTaskOutbox({appId:'main',runtime:runtime as any,control:control as any,transport:{} as any,prepareOffer:async()=>({}),wake});stops.push(()=>driver.stop());driver.start();await vi.advanceTimersByTimeAsync(1);
  actions.push({id:'b',kind:'wake_review',parentTaskId:'p',planRevision:1});notify('p');release();
  // Bun's fake-timer advance does not drain the resolved-wake continuation
  // chain before the next deadline sweep; flush microtasks explicitly so the
  // notification-during-await survival assertion runs identically on both engines.
  for(let i=0;i<10;i++)await Promise.resolve();
  await vi.advanceTimersByTimeAsync(2);
  expect(delivered).toEqual(['a','b']);expect(runtime.listReadyParents).toHaveBeenCalledTimes(1);
 });
 it('lost process-local update heals from durable wait at bounded sweep while stale terminal index never remains authority',()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);const f=fixture(),store=new InternalParentWaitStore(f.dir);
  const input={parentTaskId:'p',planRevision:1,turn:{larkAppId:'main',sessionId:'s',turnId:'t'},origin:{chatId:'c',sourceMessageId:'m',requesterOpenId:'u',authContextRef:'ref'},execution:{workerGeneration:1,nativeSessionId:'n',nativeTurnId:'nt',runtimeBindingId:'b'}};
  const first=store.prepare(input);expect(store.listActive()).toHaveLength(1);
  const key=(turn:typeof input.turn)=>hash(JSON.stringify([turn.larkAppId,turn.sessionId,turn.turnId,null]));
  const path=join(f.dir,'internal-parent-wait-v1',`${key(input.turn)}.json`);const terminal={...JSON.parse(readFileSync(path,'utf8')),phase:'delivered'};writeFileSync(path,JSON.stringify(terminal));expect(store.listActive()).toEqual([]);
  const next={...first,turn:{...input.turn,sessionId:'lost-notify'}};writeFileSync(join(f.dir,'internal-parent-wait-v1',`${key(next.turn)}.json`),JSON.stringify(next));expect(store.listActive()).toEqual([]);
  vi.advanceTimersByTime(300001);expect(store.listActive().map(r=>r.turn.sessionId)).toEqual(['lost-notify']);
 });
});

it('a corrupt durable control/report row cannot starve a separate healthy offer or pending ACK',()=>{
 const f=fixture(2);const db=f.db();try{
  db.prepare("INSERT INTO controls(id,source_app,chat_id,root_id,envelope,status) VALUES(?,?,?,?,?,?)").run('corrupt','main','c','r','{broken','offered');
  db.prepare('INSERT INTO worker_reports(id,envelope) VALUES(?,?)').run('corrupt-report','{broken');
 }finally{db.close();}
 // Existing leased claim remains exact; the other healthy offer must be admitted.
 const healthy={...f.offer,eventId:'healthy-offer',taskId:'healthy'};f.inbox.acceptControl(healthy,internalTaskFingerprint(healthy));
 expect(f.inbox.claimOffers().map(c=>c.envelope.taskId)).toEqual(['healthy']);
 f.inbox.completeStart(f.claim);f.inbox.queueReport(f.claim.sessionId,'ACK',{});
 expect(f.inbox.pendingReports().map(r=>r.kind)).toEqual(['ACK']);
});

it('schema-corrupt presence cannot pass a shape that crashes registry observation for healthy work',()=>{
 const f=fixture(),db=f.db();try{db.prepare('INSERT INTO worker_presence(app_id,seq,received_at,payload) VALUES(?,?,?,?)').run('main',1,Date.now(),JSON.stringify({online:true,running:0,capacity:1,extra:'corruption'}));}finally{db.close();}
 expect(f.inbox.observedPeers()).toEqual([]);
 const presence:InternalTaskEnvelope={...f.offer,eventId:'presence-repair',kind:'PRESENCE',seq:Math.floor(Date.now()/60_000),payload:{online:true,running:0,capacity:1}};
 f.inbox.acceptControl(presence,internalTaskFingerprint(presence));expect(f.inbox.observedPeers()).toHaveLength(1);
});
