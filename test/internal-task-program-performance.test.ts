import {InternalTaskControl} from '../src/core/internal-task-control.js';
import {InternalAgentRegistry} from '../src/services/internal-agent-registry.js';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';
import {it,expect,vi,afterEach,beforeEach} from 'vitest';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {InternalTaskOutbox} from '../src/services/internal-task-outbox.js';
import {InternalParentWaitStore,type InternalWaitRequest} from '../src/core/internal-parent-wait.js';
import {InternalTaskProgramPump} from '../src/services/internal-task-program-pump.js';
import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {openDatabaseSyncOrThrow} from '../src/services/sqlite-compat.js';
const dirs:string[]=[];const stops:Array<()=>void>=[];const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function dir(){const p=mkdtempSync(join(tmpdir(),'internal-perf-'));dirs.push(p);return p;}
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(1800000000000);});afterEach(()=>{stops.splice(0).forEach(f=>f());vi.useRealTimers();vi.restoreAllMocks();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
it('1000 historical outbox parents leave the hot path; notifications address only the changed parent',async()=>{
 const root=dir(),runtime=new InternalTaskRuntimeStore(root,'main');
 const control=new InternalTaskControl(root,'main',new InternalAgentRegistry([],{hostId:'host',isLocalApp:()=>false}),runtime);
 runtime.transition({kind:'plan',parentTaskId:'seed',planRevision:1,eventId:'plan',tasks:[{taskId:'task',operationId:'op',dependencies:[],inputDigest:'i',contractDigest:'c',producerId:'worker'}]});
 runtime.transition({kind:'cancel',parentTaskId:'seed',planRevision:1,eventId:'cancel'});
 for(const action of runtime.pendingActions('seed'))runtime.markActionDelivered('seed',action.id);
 const path=join(root,'internal-task-runtime-v1',hash('main')),template=JSON.parse(readFileSync(join(path,`${hash('seed')}.json`),'utf8'));
 for(let i=0;i<1000;i++){const parent=`old-${i}`,record=structuredClone(template);record.state.parentTaskId=parent;writeFileSync(join(path,`${hash(parent)}.json`),JSON.stringify(record));}
 writeFileSync(join(path,`${'f'.repeat(64)}.json`),'{'); // corrupt history cannot starve valid active work
 const scans=vi.spyOn(runtime,'listReadyParents'),reads=vi.spyOn(runtime,'nextMaintenanceAt');
 const driver=new InternalTaskOutbox({appId:'main',runtime,control,transport:{} as any,prepareOffer:async()=>({}),wake:async()=>{}});stops.push(()=>driver.stop());driver.start();
 await vi.advanceTimersByTimeAsync(1);const initial=reads.mock.calls.length;expect(initial).toBe(1001);expect(scans).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(120000);expect(reads).toHaveBeenCalledTimes(initial);expect(scans).toHaveBeenCalledTimes(1);
 driver.notify('seed');await vi.advanceTimersByTimeAsync(1);expect(reads).toHaveBeenCalledTimes(initial+1);
 await vi.advanceTimersByTimeAsync(180000);expect(scans).toHaveBeenCalledTimes(2);
 driver.stop();const restarted=new InternalTaskOutbox({appId:'main',runtime:new InternalTaskRuntimeStore(root,'main'),control,transport:{} as any,prepareOffer:async()=>({}),wake:async()=>{}});stops.push(()=>restarted.stop());restarted.start();await vi.advanceTimersByTimeAsync(1);
});
it('1000 delivered waits are read only at index rebuild; new waits appear immediately and corruption is isolated',()=>{
 const root=dir(),store=new InternalParentWaitStore(root);
 const request:InternalWaitRequest={parentTaskId:'parent',planRevision:1,turn:{larkAppId:'main',sessionId:'s',turnId:'t',dispatchAttempt:1},origin:{chatId:'c',sourceMessageId:'m',requesterOpenId:'u',authContextRef:'auth'},execution:{workerGeneration:1,nativeSessionId:'n',nativeTurnId:'nt',runtimeBindingId:'b'}};
 const original=store.prepare(request);store.markDelivered(request.turn,{chatId:'c',messageId:'final'});
 const folder=join(root,'internal-parent-wait-v1');
 for(let i=0;i<1000;i++){const r={...original,phase:'delivered',turn:{...request.turn,sessionId:`history-${i}`}};const key=hash(JSON.stringify([r.turn.larkAppId,r.turn.sessionId,r.turn.turnId,1]));writeFileSync(join(folder,`${key}.json`),JSON.stringify(r));}
 writeFileSync(join(folder,`${'f'.repeat(64)}.json`),'{');const errors=vi.fn(),reads=vi.spyOn(store,'read');
 // Synthetic writes bypass the index warmed by prepare; force the next
 // authoritative rebuild while retaining the exact 1001-read assertion.
 vi.advanceTimersByTime(300001);
 expect(store.listActive(errors)).toEqual([]);const initial=reads.mock.calls.length;expect(initial).toBe(1001);expect(errors).toHaveBeenCalledTimes(1);
 for(let i=0;i<100;i++)store.listActive(errors);expect(reads).toHaveBeenCalledTimes(initial);
 const active={...request,turn:{...request.turn,sessionId:'active'}};store.prepare(active);reads.mockClear();
 for(let i=0;i<100;i++)expect(store.listActive(errors)).toHaveLength(1);expect(reads).toHaveBeenCalledTimes(100);
 store.markDelivered(active.turn,{chatId:'c',messageId:'final-active'});reads.mockClear();expect(store.listActive(errors)).toEqual([]);expect(reads).not.toHaveBeenCalled();
 vi.advanceTimersByTime(300001);store.listActive(errors);expect(reads.mock.calls.length).toBe(1002);
});
it('program events coalesce, notifications during await survive, overdue failures back off, idle does not spin',async()=>{
 let finish!:()=>void;const run=vi.fn().mockImplementationOnce(()=>new Promise<void>(r=>{finish=r;})).mockResolvedValue(undefined);
 const pump=new InternalTaskProgramPump({run,nextDueAt:()=>undefined,recoveryMs:60000});stops.push(()=>pump.stop());pump.start();await vi.advanceTimersByTimeAsync(1);
 for(let i=0;i<100;i++)pump.notify();expect(run).toHaveBeenCalledTimes(1);finish();
 // Bun's fake-timer advance does not always drain the resolved-run continuation
 // before firing the coalesced schedule(0); flush the promise chain explicitly
 // so both engines observe the same post-await coalesced second run.
 for(let i=0;i<10;i++)await Promise.resolve();
 await vi.advanceTimersByTimeAsync(1);expect(run).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(59000);expect(run).toHaveBeenCalledTimes(2);await vi.advanceTimersByTimeAsync(1001);expect(run).toHaveBeenCalledTimes(3);
 const failing=vi.fn(async()=>{throw new Error('offline');});const retry=new InternalTaskProgramPump({run:failing,nextDueAt:()=>Date.now()});stops.push(()=>retry.stop());retry.start();await vi.advanceTimersByTimeAsync(60000);expect(failing.mock.calls.length).toBeLessThan(8);
});
it('1000 terminal worker sessions leave active queries; restart rebuild restores missing active indexes',()=>{
 const root=dir(),worker=new InternalTaskWorkerInbox(root,'worker');worker.pendingReports();
 const db=openDatabaseSyncOrThrow(join(root,'internal-task-transport-v1',`${hash('worker')}.sqlite`));
 // Synthetic historical fixtures need one durable commit, not 3000 independent
 // fsyncs competing with the whole suite. Scale and query assertions stay exact.
 try{db.exec('BEGIN IMMEDIATE');for(let i=0;i<1000;i++){const id=`s-${i}`;db.prepare("INSERT INTO controls(id,source_app,chat_id,root_id,status,session_id,envelope) VALUES(?,?,?,?,?,?,?)").run(id,'main','c','r','started',id,'{}');db.prepare('INSERT INTO worker_terminal VALUES(?,?)').run(id,0);db.prepare('INSERT INTO worker_usage_checks VALUES(?,?,?)').run(id,0,4);}
 const offer={version:1,eventId:'event',kind:'OFFER',taskId:'t',parentTaskId:'p',attempt:1,planRevision:1,seq:1,sourceAppId:'main',targetAppId:'worker',executionChatId:'c',executionRootId:'r',payload:{}};
 db.prepare("INSERT INTO controls(id,source_app,chat_id,root_id,status,session_id,envelope) VALUES(?,?,?,?,?,?,?)").run('active','main','c','r','started','active',JSON.stringify(offer));
 db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}finally{db.close();}
 worker.recoverActiveIndexes();expect(worker.startedExecutions().map(e=>e.sessionId)).toEqual(['active']);expect(worker.dueUsageSessions()).toEqual([]);
 for(let i=0;i<100;i++){expect(worker.startedExecutions()).toHaveLength(1);expect(worker.nextWorkAt()).toBeGreaterThan(Date.now());}
 const reopened=new InternalTaskWorkerInbox(root,'worker');reopened.recoverActiveIndexes();expect(reopened.startedExecutions()).toHaveLength(1);
});
