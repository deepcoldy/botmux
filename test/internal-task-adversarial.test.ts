import { describe, expect, it } from 'vitest';
import { createInternalTaskState, transitionInternalTask, type InternalTaskEvent, type TaskContract } from '../src/core/internal-task-state.js';
const task: TaskContract = { taskId: 'write', operationId: 'op:write', dependencies: [], inputDigest: 'input', contractDigest: 'contract', producerId: 'worker' };
function harness() {
  let state = createInternalTaskState('parent'); let seq = 0;
  return { get state() { return state; },
    send(e: Record<string, unknown>) { const next = transitionInternalTask(state, { parentTaskId: 'parent', eventId: `e${++seq}`, ...e } as InternalTaskEvent); state = next.state; return next.actions; },
    restart() { state = JSON.parse(JSON.stringify(state)); },
  };
}
describe('independent internal-task adversarial scenarios', () => {
  it('does not replay an unresolved write when a new plan replaces the failed attempt', () => {
    const h = harness(); h.send({kind:'plan',planRevision:1,tasks:[task]});
    h.send({kind:'failed',planRevision:1,taskId:'write',attempt:1,result:{evidence:['verified receipt'],output:null,sideEffect:'unknown'}});
    h.restart();
    expect(h.send({kind:'plan',planRevision:2,tasks:[task]}).filter(a=>a.kind==='offer')).toEqual([]);
  });
  it('does not interpret a lost failure receipt as proof that no side effect occurred', () => {
    const h = harness(); h.send({kind:'plan',planRevision:1,tasks:[task]});
    h.send({kind:'started',planRevision:1,taskId:'write',attempt:1});
    h.send({kind:'failed',planRevision:1,taskId:'write',attempt:1}); h.restart();
    expect(h.send({kind:'retry',planRevision:1,taskId:'write',attempt:1}).filter(a=>a.kind==='offer')).toEqual([]);
  });
  it('keeps cancellation before offer across restart and blocks delayed starts', () => {
    const h = harness(); h.send({kind:'cancel',planRevision:2,taskId:'write'}); h.restart();
    expect(h.send({kind:'plan',planRevision:2,tasks:[task]})).toEqual([]);
    h.send({kind:'started',planRevision:2,taskId:'write',attempt:1});
    expect(h.state.tasks.write.status).toBe('cancelled');
  });
  it('ignores old attempts after a positively side-effect-free retry', () => {
    const h = harness(); h.send({kind:'plan',planRevision:1,tasks:[task]});
    h.send({kind:'failed',planRevision:1,taskId:'write',attempt:1,result:{evidence:['verified receipt'],output:null,sideEffect:'none'}});
    h.send({kind:'retry',planRevision:1,taskId:'write',attempt:1});
    h.send({kind:'result',planRevision:1,taskId:'write',attempt:1,result:{evidence:['verified receipt'],output:'old',sideEffect:'none'}});
    expect(h.state.tasks.write.status).toBe('offered'); expect(h.state.tasks.write.attempt).toBe(2);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InternalTaskRuntimeStore, drainInternalTaskInbox } from '../src/core/internal-task-runtime-store.js';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { admitInternalTaskMessage, INTERNAL_TASK_PREFIX, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
describe('independent durable protocol intake', () => {
  it('100 progress events survive inbox draining without a review intent; conflicts cannot replace a result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'internal-adversarial-'));
    try {
      const runtime = new InternalTaskRuntimeStore(dir, 'main'), inbox = new InternalTaskInboxStore(dir, 'main');
      runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[task]});
      runtime.bindExecutionRoute('parent','write',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
      runtime.transition({kind:'park',parentTaskId:'parent',eventId:'park',planRevision:1});
      const send = (envelope: InternalTaskEnvelope) => {
        const admitted=admitInternalTaskMessage(INTERNAL_TASK_PREFIX+JSON.stringify(envelope), { verifiedSourceAppId:'worker', senderType:'bot',receiverAppId:'main',chatId:'group',rootId:'root',fixedChatId:'group',allowedAppIds:new Set(['worker','main']) });
        expect(admitted.kind).toBe('accepted');
        if(admitted.kind!=='accepted') throw new Error('admission failed');
        return inbox.accept(admitted.envelope,admitted.fingerprint);
      };
      const base: InternalTaskEnvelope={version:1,eventId:'p',kind:'PROGRESS',taskId:'write',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{}};
      for(let i=0;i<100;i++) send({...base,eventId:`progress-${i}`,seq:i+1});
      expect(drainInternalTaskInbox(inbox,runtime)).toEqual({processed:100,pending:0});
      expect(runtime.snapshot('parent')?.phase).toBe('waiting');
      expect(runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toEqual([]);
      const result={...base,eventId:'done',kind:'RESULT' as const,seq:101,payload:{outcome:'completed',output:'first',sideEffect:'none',evidence:['verified receipt']}};
      expect(send(result)).toBe('new');
      expect(send({...result,payload:{...result.payload,output:'conflicting'}})).toBe('conflict');
      drainInternalTaskInbox(inbox,runtime);
      expect(send(result)).toBe('duplicate');
      drainInternalTaskInbox(inbox,new InternalTaskRuntimeStore(dir,'main'));
      expect(runtime.snapshot('parent')?.tasks.write.result?.output).toBe('first');
      expect(runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});


describe('independent report execution route binding', () => {
  it('rejects another topic and preserves an early report until its exact route is bound', () => {
    const dir=mkdtempSync(join(tmpdir(),'internal-route-'));
    try {
      const runtime=new InternalTaskRuntimeStore(dir,'main'), inbox=new InternalTaskInboxStore(dir,'main');
      runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[task]});
      const envelope: InternalTaskEnvelope={version:1,eventId:'result',kind:'RESULT',taskId:'write',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{outcome:'completed',output:'answer',sideEffect:'none',evidence:['verified receipt']}};
      inbox.accept(envelope,'a'.repeat(64));
      expect(drainInternalTaskInbox(inbox,runtime)).toEqual({processed:0,pending:1});
      expect(runtime.snapshot('parent')?.tasks.write.status).toBe('offered');
      runtime.bindExecutionRoute('parent','write',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
      expect(runtime.acceptReport({...envelope,executionRootId:'wrong-topic'},'b'.repeat(64))).toBe('rejected');
      expect(()=>runtime.bindExecutionRoute('parent','write',1,1,{producerId:'worker',chatId:'group',rootId:'wrong-topic'})).toThrow();
      inbox.ready('parent',runtime.readyEpoch('parent'));
      expect(drainInternalTaskInbox(inbox,new InternalTaskRuntimeStore(dir,'main'))).toEqual({processed:1,pending:0});
      expect(runtime.snapshot('parent')?.tasks.write.result?.output).toBe('answer');
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});

describe('independent partial persistence recovery', () => {
  it('recovers a committed result when inbox processed-marker write fails', () => {
    const dir=mkdtempSync(join(tmpdir(),'internal-partial-'));
    try {
      const runtime=new InternalTaskRuntimeStore(dir,'main'), inbox=new InternalTaskInboxStore(dir,'main');
      runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan',planRevision:1,tasks:[task]});
      runtime.bindExecutionRoute('parent','write',1,1,{producerId:'worker',chatId:'group',rootId:'root'});
      runtime.transition({kind:'park',parentTaskId:'parent',eventId:'park',planRevision:1});
      const envelope: InternalTaskEnvelope={version:1,eventId:'result',kind:'RESULT',taskId:'write',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{outcome:'completed',output:'answer',sideEffect:'none',evidence:['verified receipt']}};
      inbox.accept(envelope,'a'.repeat(64));
      expect(()=>drainInternalTaskInbox({pendingEntries:()=>inbox.pendingEntries(),markProcessed:()=>{throw new Error('injected marker disk failure');}},runtime)).toThrow('injected marker disk failure');
      expect(inbox.pending()).toHaveLength(1);
      expect(runtime.snapshot('parent')?.tasks.write.status).toBe('completed');
      expect(drainInternalTaskInbox(new InternalTaskInboxStore(dir,'main'),new InternalTaskRuntimeStore(dir,'main'))).toEqual({processed:1,pending:0});
      expect(runtime.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
const wire: InternalTaskEnvelope={version:1,eventId:'once',kind:'RESULT',taskId:'write',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'worker',targetAppId:'main',executionChatId:'group',executionRootId:'root',payload:{output:'private-result'}};
describe('independent sqlite inbox durability', () => {
  it('retains replay fingerprints after processed payload compaction and restart', () => {
    const dir=mkdtempSync(join(tmpdir(),'internal-sqlite-'));
    try {
      const store=new InternalTaskInboxStore(dir,'main');
      expect(store.accept(wire,'a'.repeat(64))).toBe('new');
      store.markProcessed(wire,'a'.repeat(64));
      const restarted=new InternalTaskInboxStore(dir,'main');
      expect(restarted.pendingEntries()).toEqual([]);
      expect(restarted.accept(wire,'a'.repeat(64))).toBe('duplicate');
      expect(restarted.accept({...wire,payload:{output:'different'}},'b'.repeat(64))).toBe('conflict');
      restarted.markProcessed(wire,'a'.repeat(64));
      expect(restarted.pendingEntries()).toHaveLength(1); // conflicting RESULT is retained for reconciliation
      expect(restarted.pendingEntries()[0].fingerprint).toBe('b'.repeat(64));
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('admits exactly one concurrent process and never replaces a conflicting fingerprint', async () => {
    const dir=mkdtempSync(join(tmpdir(),'internal-concurrent-'));
    const children: ReturnType<typeof spawnTsEvalWithRepoImports>[]=[];
    try {
      const ready: Promise<void>[]=[], results: Promise<string>[]=[];
      for(let i=0;i<4;i++) {
        const fp=(i%2?'b':'a').repeat(64);
        const child=spawnTsEvalWithRepoImports(`import { InternalTaskInboxStore } from './src/core/internal-task-inbox-store.js';
          const store=new InternalTaskInboxStore(${JSON.stringify(dir)},'main');
          process.stdout.write('READY\\n');
          process.stdin.once('data',()=>{try { process.stdout.write(store.accept(${JSON.stringify(wire)},${JSON.stringify(fp)})+'\\n');process.exit(0); }catch(e){console.error(e);process.exit(1);}});`,{cwd:process.cwd(),env:process.env,stdio:['pipe','pipe','pipe']});
        children.push(child); let output='',error=''; let resolveReady!:()=>void;
        ready.push(new Promise<void>(resolve=>{resolveReady=resolve;}));
        child.stdout!.on('data',data=>{output+=String(data);if(output.includes('READY\n'))resolveReady();});
        child.stderr!.on('data',data=>{error+=String(data);});
        results.push(new Promise<string>((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve(output.trim().split('\n').at(-1)!):reject(new Error(error)));}));
      }
      await Promise.all(ready); for(const child of children)child.stdin!.end('go');
      const outcomes=await Promise.all(results);
      expect(outcomes.filter(x=>x==='new')).toHaveLength(1);
      expect(outcomes.filter(x=>x==='duplicate')).toHaveLength(1);
      expect(outcomes.filter(x=>x==='conflict')).toHaveLength(2);
      expect(new InternalTaskInboxStore(dir,'main').pending()).toHaveLength(2); // original + one deduplicated conflicting RESULT
    } finally {for(const child of children)if(child.exitCode===null)child.kill();rmSync(dir,{recursive:true,force:true});}
  },20000);
  it('does not recreate or truncate a corrupted database', () => {
    const dir=mkdtempSync(join(tmpdir(),'internal-corrupt-'));
    try {
      const store=new InternalTaskInboxStore(dir,'main');store.accept(wire,'a'.repeat(64));
      const root=join(dir,'internal-task-inbox-v1'), path=join(root,readdirSync(root).find(x=>x.endsWith('.sqlite'))!);
      writeFileSync(path,'deliberately corrupt database'); const before=readFileSync(path);
      const restarted=new InternalTaskInboxStore(dir,'main');
      expect(()=>restarted.accept(wire,'a'.repeat(64))).toThrow();
      expect(()=>restarted.pending()).toThrow();
      expect(readFileSync(path)).toEqual(before);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});
