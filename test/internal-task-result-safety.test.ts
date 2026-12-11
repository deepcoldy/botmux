import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs: string[] = [];
const task = {taskId:'write',operationId:'invoice:123:issue',dependencies:[],inputDigest:'i',contractDigest:'c',producerId:'worker'};
const base: InternalTaskEnvelope = {version:1,eventId:'r1',kind:'RESULT',taskId:'write',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{outcome:'completed',sideEffect:'none',evidence:['query-receipt'],output:'answer'}};
const fp='a'.repeat(64), fp2='b'.repeat(64);
function fixture() {
 const dir=mkdtempSync(join(tmpdir(),'internal-result-safety-'));dirs.push(dir);
 const store=new InternalTaskRuntimeStore(dir,'main');
 store.transition({kind:'plan',eventId:'plan',parentTaskId:'parent',planRevision:1,tasks:[task,{...task,taskId:'next',operationId:'invoice:123:notify',dependencies:['write']}]});
 store.bindExecutionRoute('parent','write',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
 return {store,dir};
}
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
describe('review regression: result and write safety',()=>{
 it('rejects sideEffect array instead of coercing it and starting a dependent',()=>{
  const {store}=fixture();
  expect(store.acceptReport({...base,payload:{...base.payload,sideEffect:['unknown']}},fp)).toBe('rejected');
  expect(store.pendingActions('parent').some(a=>a.taskId==='next')).toBe(false);
 });
 it('keeps a dependent pending when a completed dependency reports an unresolved unknown side effect',()=>{
  const {store}=fixture();
  const unknown={...base,payload:{outcome:'completed',sideEffect:'unknown',evidence:['ambiguous receipt'],output:null}};
  expect(store.acceptReport(unknown,fp)).toBe('processed');
  expect(store.snapshot('parent')?.tasks.next.status).toBe('pending');
  expect(store.pendingActions('parent').some(a=>a.taskId==='next'&&a.kind==='offer')).toBe(false);
 });
 it.each([[[]],[''],['  ']])('requires actual completion evidence, not %j',(evidence)=>{
  const {store}=fixture();
  expect(store.acceptReport({...base,payload:{...base.payload,evidence}},fp)).toBe('rejected');
  expect(store.pendingActions('parent').some(a=>a.taskId==='next')).toBe(false);
 });
 it('reconciles conflicting terminal reports before allowing retry',()=>{
  const {store,dir}=fixture();
  store.acceptReport({...base,payload:{outcome:'failed',sideEffect:'none',evidence:['request rejected before dispatch'],output:null}},fp);
  store.acceptReport({...base,eventId:'r2',payload:{outcome:'completed',sideEffect:'confirmed',evidence:['invoice receipt #123'],output:'issued'}},fp2);
  const restarted=new InternalTaskRuntimeStore(dir,'main');
  restarted.transition({kind:'retry',eventId:'retry',parentTaskId:'parent',planRevision:1,taskId:'write',attempt:1});
  expect(restarted.pendingActions('parent').some(a=>a.kind==='offer'&&a.taskId==='write')).toBe(false);
  expect(restarted.snapshot('parent')?.tasks.write.result?.sideEffect).toBe('unknown');
 });
 it('cannot evade a confirmed write by changing task id and producer',()=>{
  const {store}=fixture();
  store.acceptReport({...base,payload:{outcome:'completed',sideEffect:'confirmed',evidence:['invoice receipt #123'],output:'issued'}},fp);
  store.transition({kind:'plan',eventId:'plan2',parentTaskId:'parent',planRevision:2,tasks:[{...task,taskId:'renamed',producerId:'another'}]});
  expect(store.pendingActions('parent').some(a=>a.kind==='offer'&&a.taskId==='renamed')).toBe(false);
 });
 it('retains a late confirmed write after cancel and blocks its renamed replacement',()=>{
  const {store,dir}=fixture();
  store.transition({kind:'cancel',eventId:'cancel',parentTaskId:'parent',planRevision:1,taskId:'write'});
  expect(store.acceptReport({...base,payload:{outcome:'completed',sideEffect:'confirmed',evidence:['late receipt'],output:'issued'}},fp)).toBe('processed');
  const restarted=new InternalTaskRuntimeStore(dir,'main');
  restarted.transition({kind:'plan',eventId:'plan2',parentTaskId:'parent',planRevision:2,tasks:[{...task,taskId:'renamed',producerId:'another'}]});
  expect(restarted.pendingActions('parent').some(a=>a.kind==='offer'&&a.taskId==='renamed')).toBe(false);
 });
});
