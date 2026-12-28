import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { InternalTaskConsumer } from '../src/services/internal-task-consumer.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs:string[]=[];
afterEach(()=>{vi.useRealTimers();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const envelope:InternalTaskEnvelope={version:1,eventId:'event',kind:'RESULT',taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{}};
function fixture(){const dir=mkdtempSync(join(tmpdir(),'internal-consumer-'));dirs.push(dir);return new InternalTaskInboxStore(dir,'main');}
it('does not repeatedly retry permanently rejected reports on each arrival',async()=>{
 vi.useFakeTimers(); const inbox=fixture(),acceptReport=vi.fn(()=> 'rejected' as const);
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport}})});consumer.start();
 try {
  for(let i=0;i<100;i++) {inbox.accept({...envelope,eventId:`e${i}`},'a'.repeat(64));consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(1);}
  expect(acceptReport).toHaveBeenCalledTimes(100);
  expect(inbox.pendingEntries()).toHaveLength(0);
  expect(inbox.receipt({...envelope,eventId:'e0'})).toMatchObject({status:'quarantined',attempts:1,reason:'runtime_rejected'});
  consumer.notifyReady('parent',1);await vi.advanceTimersByTimeAsync(1);expect(acceptReport).toHaveBeenCalledTimes(100);
 } finally {consumer.stop();}
});
it('checks runtime writability before every fresh hydration without downloading on recovery retries',async()=>{
 vi.useFakeTimers();const inbox=fixture(),assertWritable=vi.fn(()=>{throw new Error('read-only recovery required');});
 const hasProcessedReport=vi.fn(()=>false),hydrateReport=vi.fn(async(value)=>value),acceptReport=vi.fn(()=> 'processed' as const);
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport,hasProcessedReport,assertWritable}}),hydrateReport,baseDelayMs:100,maxDelayMs:100,maxAttempts:2});consumer.start();
 try {
  inbox.accept(envelope,'a'.repeat(64));await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(100);
  expect(assertWritable).toHaveBeenCalledTimes(2);expect(hydrateReport).not.toHaveBeenCalled();expect(acceptReport).not.toHaveBeenCalled();
  expect(inbox.receipt(envelope)?.status).toBe('suspended');
 }finally{consumer.stop();}
});
it('keeps the duplicate fast path ahead of the hydration writability preflight',async()=>{
 vi.useFakeTimers();const inbox=fixture(),assertWritable=vi.fn(()=>{throw new Error('must not run');});
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport:vi.fn(()=> 'processed' as const),hasProcessedReport:()=>true,assertWritable}}),hydrateReport:vi.fn(async(value)=>value)});consumer.start();
 try {inbox.accept(envelope,'a'.repeat(64));await vi.advanceTimersByTimeAsync(1);expect(inbox.receipt(envelope)?.status).toBe('processed');expect(assertWritable).not.toHaveBeenCalled();}finally{consumer.stop();}
});
it('receiving does not execute the report consumer before the background timer',async()=>{
 vi.useFakeTimers();const inbox=fixture(),acceptReport=vi.fn(()=> 'processed' as const);
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport}})});consumer.start();
 try {inbox.accept(envelope,'a'.repeat(64));consumer.notifyAccepted();expect(acceptReport).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(1);expect(acceptReport).toHaveBeenCalledTimes(1);expect(inbox.pending()).toEqual([]);}finally{consumer.stop();}
});
it('bounds deferred retries and a route-ready event actively resumes suspended work',async()=>{
 vi.useFakeTimers(); const inbox=fixture(),acceptReport=vi.fn(()=> 'deferred' as 'deferred'|'processed');
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport}}),baseDelayMs:100,maxDelayMs:200,maxAttempts:3});consumer.start();
 try {
  inbox.accept(envelope,'a'.repeat(64));consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(1);expect(acceptReport).toHaveBeenCalledTimes(1);
  consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(50);expect(acceptReport).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50);expect(acceptReport).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(200);expect(acceptReport).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(20_000);expect(acceptReport).toHaveBeenCalledTimes(3);expect(inbox.receipt(envelope)?.status).toBe('suspended');
  acceptReport.mockReturnValue('processed');consumer.notifyReady('parent',1);await vi.advanceTimersByTimeAsync(1);expect(acceptReport).toHaveBeenCalledTimes(4);expect(inbox.receipt(envelope)?.status).toBe('processed');
 }finally{consumer.stop();}
});
it('backs off retryable errors and automatically recovers storage without another message',async()=>{
 vi.useFakeTimers();const inbox=fixture(),acceptReport=vi.fn(()=> 'processed' as const);let available=false;
 inbox.accept(envelope,'a'.repeat(64));const getResources=vi.fn(()=>{if(!available)throw new Error('storage unavailable');return {inbox,runtime:{acceptReport}};});
 const consumer=new InternalTaskConsumer({getResources,baseDelayMs:100,maxDelayMs:200});consumer.start();
 try{await vi.advanceTimersByTimeAsync(1);expect(getResources).toHaveBeenCalledTimes(1);available=true;await vi.advanceTimersByTimeAsync(100);expect(acceptReport).toHaveBeenCalledTimes(1);expect(inbox.receipt(envelope)?.status).toBe('processed');}finally{consumer.stop();}
});
it('persists retryable backoff across a consumer restart',async()=>{
 vi.useFakeTimers();const inbox=fixture(),acceptReport=vi.fn(()=>{throw new Error('retryable runtime disk error');});
 const options={getResources:()=>({inbox,runtime:{acceptReport}}),baseDelayMs:100,maxDelayMs:200,maxAttempts:2};
 const first=new InternalTaskConsumer(options);first.start();inbox.accept(envelope,'a'.repeat(64));await vi.advanceTimersByTimeAsync(1);first.stop();
 expect(inbox.receipt(envelope)).toMatchObject({status:'retryable',attempts:1});const second=new InternalTaskConsumer(options);second.start();
 try{await vi.advanceTimersByTimeAsync(50);expect(acceptReport).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(50);expect(acceptReport).toHaveBeenCalledTimes(2);expect(inbox.receipt(envelope)?.status).toBe('suspended');}finally{second.stop();}
});
it('new arrivals do not bypass the receiver-wide storage recovery backoff',async()=>{
 vi.useFakeTimers();const getResources=vi.fn(()=>{throw new Error('disk unavailable');});
 const consumer=new InternalTaskConsumer({getResources,baseDelayMs:100,maxDelayMs:200});consumer.start();
 try{await vi.advanceTimersByTimeAsync(1);for(let i=0;i<100;i++)consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(50);expect(getResources).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(50);expect(getResources).toHaveBeenCalledTimes(2);}finally{consumer.stop();}
});

import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
it('retains conflicting RESULT facts and reconciles through the real runtime without replacing the original',async()=>{
 vi.useFakeTimers();const dir=mkdtempSync(join(tmpdir(),'internal-conflict-'));dirs.push(dir);
 const inbox=new InternalTaskInboxStore(dir,'main'),runtime=new InternalTaskRuntimeStore(dir,'main');
 runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[{taskId:'task',operationId:'business-write',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'}]});
 runtime.bindExecutionRoute('parent','task',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
 runtime.transition({kind:'park',parentTaskId:'parent',eventId:'park',planRevision:1});
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime})});consumer.start();
 const original={...envelope,payload:{outcome:'completed',evidence:['first-receipt'],output:'first',sideEffect:'none'}};
 const conflict={...envelope,payload:{outcome:'completed',evidence:['write-receipt'],output:'second',sideEffect:'confirmed'}};
 try {
  expect(inbox.accept(original,'a'.repeat(64))).toBe('new');consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(1);
  expect(inbox.receipt(original)?.status).toBe('processed');
  expect(inbox.accept(conflict,'b'.repeat(64))).toBe('conflict');consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(1);
  expect(inbox.conflicts(original)).toMatchObject([{envelope:conflict,status:'quarantined',reason:'conflict_reconciled'}]);
  expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);
  expect(runtime.snapshot('parent')?.reconciledOperations).toContain('business-write');
  expect(inbox.receipt(original)?.status).toBe('processed');
  expect(inbox.accept(conflict,'b'.repeat(64))).toBe('conflict');consumer.notifyAccepted();await vi.advanceTimersByTimeAsync(1);
  expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);expect(inbox.conflicts(original)).toHaveLength(1);
 }finally{consumer.stop();}
});
it('route binding actively wakes a deferred report through the real runtime callback',async()=>{
 vi.useFakeTimers();const dir=mkdtempSync(join(tmpdir(),'internal-ready-'));dirs.push(dir);
 const inbox=new InternalTaskInboxStore(dir,'main'),runtime=new InternalTaskRuntimeStore(dir,'main');
 runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[{taskId:'task',operationId:'query',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'}]});
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime}),baseDelayMs:10000});
 const off=runtime.onReady(parent=>consumer.notifyReady(parent,runtime.readyEpoch(parent)));consumer.start();
 try {
  inbox.accept({...envelope,payload:{outcome:'completed',evidence:['evidence'],output:'answer',sideEffect:'none'}},'a'.repeat(64));await vi.advanceTimersByTimeAsync(1);
  expect(inbox.receipt(envelope)?.status).toBe('deferred');
  runtime.bindExecutionRoute('parent','task',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
  await vi.advanceTimersByTimeAsync(1);expect(inbox.receipt(envelope)?.status).toBe('processed');
 }finally{consumer.stop();off();}
});
it('recovers a lost processed marker after the durable claim lease without another message',async()=>{
 vi.useFakeTimers();const inbox=fixture(),acceptReport=vi.fn().mockReturnValueOnce('processed').mockReturnValue('duplicate');
 const settle=inbox.settle.bind(inbox);vi.spyOn(inbox,'settle').mockImplementationOnce(()=>{throw new Error('marker disk failure');}).mockImplementation(settle);
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport}}),baseDelayMs:100,maxDelayMs:200});consumer.start();
 try {
  inbox.accept(envelope,'a'.repeat(64));await vi.advanceTimersByTimeAsync(1);expect(inbox.receipt(envelope)?.status).toBe('processing');
  await vi.advanceTimersByTimeAsync(1000);expect(acceptReport).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);expect(acceptReport).toHaveBeenCalledTimes(2);expect(inbox.receipt(envelope)?.status).toBe('processed');
 }finally{consumer.stop();}
});
it('restores a suspended report after route commit crashed before notification, but never retries an unchanged epoch',async()=>{
 vi.useFakeTimers();const dir=mkdtempSync(join(tmpdir(),'internal-ready-crash-'));dirs.push(dir);
 const inbox=new InternalTaskInboxStore(dir,'main'),runtime=new InternalTaskRuntimeStore(dir,'main');
 runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[{taskId:'task',operationId:'query',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'}]});
 const report={...envelope,payload:{outcome:'completed',evidence:['verified-data'],output:'answer',sideEffect:'none'}};
 inbox.accept(report,'a'.repeat(64));const acceptReport=vi.spyOn(runtime,'acceptReport');
 const options={getResources:()=>({inbox,runtime}),maxAttempts:1};
 const first=new InternalTaskConsumer(options);first.start();await vi.advanceTimersByTimeAsync(1);first.stop();
 expect(inbox.receipt(envelope)).toMatchObject({status:'suspended',attempts:1});expect(acceptReport).toHaveBeenCalledTimes(1);
 const unchanged=new InternalTaskConsumer(options);unchanged.start();await vi.advanceTimersByTimeAsync(100_000);unchanged.stop();
 expect(acceptReport).toHaveBeenCalledTimes(1);expect(inbox.receipt(envelope)?.status).toBe('suspended');
 // Commit new readiness but deliberately do not subscribe to onReady (crash window).
 runtime.bindExecutionRoute('parent','task',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
 const restartedRuntime=new InternalTaskRuntimeStore(dir,'main');
 const restarted=new InternalTaskConsumer({getResources:()=>({inbox:new InternalTaskInboxStore(dir,'main'),runtime:restartedRuntime}),maxAttempts:1});restarted.start();
 try{await vi.advanceTimersByTimeAsync(1);expect(inbox.receipt(envelope)?.status).toBe('processed');expect(restartedRuntime.snapshot('parent')?.tasks.task.status).toBe('completed');}finally{restarted.stop();}
});
it.each([true,false])('limits expired-last-claim reconciliation to read-only bounded retries (recovers=%s)',async(recovers)=>{
 vi.useFakeTimers();const inbox=fixture(),now=Date.now();inbox.accept(envelope,'a'.repeat(64),now-300);
 inbox.claimDue(now-200,1,2,100);inbox.claimDue(now-100,1,2,100); // two execution leases, no settlement
 const acceptReport=vi.fn(()=> 'processed' as const),hasProcessedReport=vi.fn(()=>{throw new Error('runtime store unavailable');});
 if(recovers)hasProcessedReport.mockImplementationOnce(()=>{throw new Error('runtime store unavailable');}).mockImplementation(()=>true);
 const consumer=new InternalTaskConsumer({getResources:()=>({inbox,runtime:{acceptReport,hasProcessedReport}}),maxAttempts:2,baseDelayMs:100,maxDelayMs:200});consumer.start();
 try {
  await vi.advanceTimersByTimeAsync(1);expect(hasProcessedReport).toHaveBeenCalledTimes(1);expect(acceptReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);expect(hasProcessedReport).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);expect(hasProcessedReport).toHaveBeenCalledTimes(2);expect(acceptReport).not.toHaveBeenCalled();
  expect(inbox.receipt(envelope)?.status).toBe(recovers?'processed':'suspended');
 }finally{consumer.stop();}
});
it('does not exhaust read-only recovery when successful proof lookup is followed by another lost settlement',async()=>{
 vi.useFakeTimers();const dir=mkdtempSync(join(tmpdir(),'internal-double-settle-'));dirs.push(dir);
 const runtime=new InternalTaskRuntimeStore(dir,'main'),inbox=new InternalTaskInboxStore(dir,'main');
 runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[{taskId:'task',operationId:'query',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'}]});
 runtime.bindExecutionRoute('parent','task',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
 inbox.accept({...envelope,payload:{outcome:'completed',evidence:['verified-data'],output:'answer',sideEffect:'none'}},'a'.repeat(64));
 vi.spyOn(inbox,'settle').mockImplementationOnce(()=>{throw new Error('execution settlement lost');});
 const first=new InternalTaskConsumer({getResources:()=>({inbox,runtime}),maxAttempts:1});first.start();await vi.advanceTimersByTimeAsync(1);first.stop();
 const secondInbox=new InternalTaskInboxStore(dir,'main');vi.spyOn(secondInbox,'settle').mockImplementationOnce(()=>{throw new Error('read-only settlement lost');});
 const accept=vi.spyOn(runtime,'acceptReport'),lookup=vi.spyOn(runtime,'hasProcessedReport');
 const second=new InternalTaskConsumer({getResources:()=>({inbox:secondInbox,runtime}),maxAttempts:1});second.start();await vi.advanceTimersByTimeAsync(30_000);second.stop();
 expect(lookup).toHaveBeenCalledTimes(1);expect(accept).not.toHaveBeenCalled();expect(inbox.receipt(envelope)?.status).toBe('processing');
 const third=new InternalTaskConsumer({getResources:()=>({inbox:new InternalTaskInboxStore(dir,'main'),runtime}),maxAttempts:1});third.start();
 try{await vi.advanceTimersByTimeAsync(30_000);expect(lookup).toHaveBeenCalledTimes(2);expect(accept).not.toHaveBeenCalled();expect(inbox.receipt(envelope)?.status).toBe('processed');expect(runtime.executionFacts('parent')[0].facts).toHaveLength(1);}finally{third.stop();}
});
