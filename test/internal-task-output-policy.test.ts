import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertInternalWorkerImAllowed,recordInternalWorkerOutputException } from '../src/services/internal-task-output-policy.js';
import { InternalTaskWorkerInbox } from '../src/services/internal-task-transport.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'internal-output-'));dirs.push(dir);const inbox=new InternalTaskWorkerInbox(dir,'worker');
 inbox.acceptControl({version:1,eventId:'offer',kind:'OFFER',sourceAppId:'main',targetAppId:'worker',taskId:'task',parentTaskId:'parent',planRevision:1,attempt:1,seq:1,executionChatId:'internal',executionRootId:'root',payload:{}},'a'.repeat(64));
 const claim=inbox.claimOffers()[0];inbox.completeStart(claim);
 return {dir,inbox,session:{sessionId:claim.sessionId,larkAppId:'worker'}};
}
describe('internal worker output is program-owned',()=>{
 it('refuses ordinary IM even after a marker is lost; ordinary user sessions retain normal path',()=>{
  const f=fixture();expect(()=>assertInternalWorkerImAllowed(f.dir,'worker',f.session)).toThrow(/internal_worker_im_forbidden/);
  expect(()=>assertInternalWorkerImAllowed(f.dir,'worker',{sessionId:'ordinary'})).not.toThrow();
 });
 it('intercepts actual automatic final handler and records uncertainty, never calls user transport',()=>{
  const f=fixture(),done=vi.fn(),sessionReply=vi.fn();
  const ds={session:f.session,larkAppId:'worker'};
  const final=loadWorkerPoolFunction('deliverFinalOutput',{config:{session:{dataDir:f.dir}},logger:{warn:vi.fn()},requireCallbacks:()=>({sessionReply})});
  final(ds,{type:'final_output',turnId:'offer',content:'authorization is required'},'t',0,done);
  expect(sessionReply).not.toHaveBeenCalled();expect(done).toHaveBeenCalledWith(false);
  const reports=f.inbox.pendingReports();expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({kind:'RESULT',targetAppId:'main',executionChatId:'internal',executionRootId:'root',payload:{outcome:'failed',sideEffect:'unknown',output:{code:'internal_unstructured_final',detail:'authorization is required'}}});
 });
 it('exception result preserves later authentic success as a distinct event instead of overwriting/discarding it',()=>{
  const f=fixture();recordInternalWorkerOutputException(f.dir,'worker',f.session,'offer','auth_required');
  f.inbox.queueReport(f.session.sessionId,'RESULT',{outcome:'completed',sideEffect:'confirmed',evidence:['receipt'],output:'done'});
  expect(f.inbox.pendingReports()).toHaveLength(2);
  expect(new Set(f.inbox.pendingReports().map(e=>e.eventId)).size).toBe(2);
 });
 it('a previously structured result is not overwritten by a following natural-language final',()=>{
  const f=fixture();f.inbox.queueReport(f.session.sessionId,'RESULT',{outcome:'completed',sideEffect:'none',evidence:['proof'],output:'done'});
  recordInternalWorkerOutputException(f.dir,'worker',f.session,'offer','unstructured','done');
  expect(f.inbox.pendingReports()).toHaveLength(1);expect(f.inbox.pendingReports()[0].payload.outcome).toBe('completed');
 });
});
