import {mkdtempSync,rmSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalTaskBlockedStore} from '../src/services/internal-task-blocked-store.js';
import {InternalTaskBlockedRuntime} from '../src/services/internal-task-blocked-runtime.js';
import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'internal-block-adversary-'));dirs.push(dir);const inbox=new InternalTaskWorkerInbox(dir,'worker');
 const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,sourceAppId:'main',targetAppId:'worker',taskId:'task',parentTaskId:'parent',planRevision:1,attempt:1,seq:1,executionChatId:'oc_internal',executionRootId:'om_internal',payload:{}};
 inbox.acceptControl(offer,'a'.repeat(64));const claim=inbox.claimOffers()[0];inbox.completeStart(claim);
 const executor={appId:'worker',sessionId:claim.sessionId,turnId:'offer',workerGeneration:1},request={kind:'authentication' as const,provider:'lark-cli' as const,scopes:['doc:read']};
 const input={executor,request,parentTaskId:'parent',taskId:'task',planRevision:1,attempt:1};
 const store=new InternalTaskBlockedStore(dir,'worker');return {dir,inbox,offer,executor,request,input,store};}
it.each(['cancelled','needs_recovery'] as const)('late submission callback cannot resurrect %s checkpoint',phase=>{
 const f=fixture(),r=f.store.create(f.input);f.store.transition(r.id,'ready');expect(f.store.claimContinuation(r.id,f.executor,'next')).toBe(true);
 f.store.transition(r.id,phase);f.store.finishContinuation(r.id,'submitted');
 expect(new InternalTaskBlockedStore(f.dir,'worker').read(r.id)?.phase).toBe(phase);expect(f.store.continuationFor(f.executor.sessionId,'next')).toBeUndefined();
});
it('repairs a missing half-written index without reusing an already consumed block tombstone',()=>{
 const f=fixture(),first=f.store.create(f.input);f.store.transition(first.id,'ready');f.store.consume(first.id,f.executor);
 const directory=join(f.dir,'internal-task-blocked-v1',readdirSync(join(f.dir,'internal-task-blocked-v1'))[0]);
 for(const file of readdirSync(directory).filter(n=>n.endsWith('.index')))unlinkSync(join(directory,file));
 const restarted=new InternalTaskBlockedStore(f.dir,'worker'),next=restarted.create(f.input);
 expect(next.id).not.toBe(first.id);expect(next.phase).toBe('waiting');expect(restarted.create(f.input).id).toBe(next.id);
 const index=readdirSync(directory).find(n=>n.endsWith('.index'))!;writeFileSync(join(directory,index),'broken');
 expect(()=>restarted.create(f.input)).toThrow();
});
it('acknowledging a parent block never substitutes for a real remote user confirmation',async()=>{
 const f=fixture(),runtime=new InternalTaskBlockedRuntime({dataDir:f.dir,appId:'worker',inbox:f.inbox,authority:()=>({schema:'botmux.internal-task-authority.v1',status:'independent_remote'} as any),current:()=>true,probe:vi.fn(async()=> 'ready')});
 const blocked=await runtime.handle(f.executor,{action:'begin',request:{kind:'confirmation',question:'Execute this write?'}});
 const parent=new InternalTaskRuntimeStore(f.dir,'main');parent.transition({kind:'plan',parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[{taskId:'task',operationId:'write',producerId:'worker',dependencies:[],inputDigest:'i',contractDigest:'c'}]});parent.bindExecutionRoute('parent','task',1,1,{producerId:'worker',chatId:'oc_internal',rootId:'om_internal'});
 const report=f.inbox.pendingReports().find(e=>e.kind==='BLOCKED')!;expect(parent.acceptReport(report,'b'.repeat(64))).toBe('processed');
 parent.transition({kind:'acknowledge_block',parentTaskId:'parent',planRevision:1,eventId:'ack',taskId:'task',attempt:1,blockId:blocked.id});parent.transition({kind:'park',parentTaskId:'parent',planRevision:1,eventId:'park'});
 expect(parent.snapshot('parent')?.tasks.task.result).toBeUndefined();expect((await runtime.handle(f.executor,{action:'check',id:blocked.id})).status).toBe('pending');expect(f.inbox.pendingReports().some(e=>e.kind==='RESUMED')).toBe(false);
 // Mutation demonstrates why the original-requester confirmation lookup is a guard.
 vi.spyOn(f.inbox,'confirmation').mockReturnValue('approved');
 expect((await runtime.handle(f.executor,{action:'check',id:blocked.id})).status).toBe('ready');
});
it('provider readiness cannot substitute for a current executor; dropping the current-executor guard changes the outcome',async()=>{
 async function scenario(removeGuard:boolean){const f=fixture();let live=true;const runtime=new InternalTaskBlockedRuntime({dataDir:f.dir,appId:'worker',inbox:f.inbox,authority:()=>({schema:'botmux.internal-task-authority.v1',status:'verified'} as any),current:()=>removeGuard||live,probe:async()=>live?'pending':'ready'});const b=await runtime.handle(f.executor,{action:'begin',request:f.request});live=false;return (await runtime.handle(f.executor,{action:'check',id:b.id})).status;}
 expect(await scenario(false)).toBe('needs_recovery');expect(await scenario(true)).toBe('ready');
});
