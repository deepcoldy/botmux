import {mkdtempSync,rmSync,writeFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalTaskConsumer} from '../src/services/internal-task-consumer.js';
import {InternalTaskInboxStore} from '../src/core/internal-task-inbox-store.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {InternalTaskTransport} from '../src/services/internal-task-transport.js';
import {hydrateInternalTaskResult} from '../src/services/internal-task-artifact-context.js';
import type {InternalTaskEnvelope} from '../src/services/internal-task-protocol.js';
const dirs:string[]=[],consumers:InternalTaskConsumer[]=[];
afterEach(()=>{consumers.splice(0).forEach(c=>c.stop());dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'internal-result-hydration-'));dirs.push(dir);const runtime=new InternalTaskRuntimeStore(dir,'main'),inbox=new InternalTaskInboxStore(dir,'main');
 runtime.transition({kind:'plan',parentTaskId:'p',planRevision:1,eventId:'plan',tasks:[{taskId:'t',operationId:'op',dependencies:[],producerId:'worker',inputDigest:'i',contractDigest:'c'}]});runtime.bindExecutionRoute('p','t',1,1,{producerId:'worker',chatId:'oc_fixed',rootId:'om_root'});return{dir,runtime,inbox};}
const base:InternalTaskEnvelope={version:1,eventId:'result',kind:'RESULT',taskId:'t',parentTaskId:'p',attempt:1,planRevision:1,seq:3,sourceAppId:'worker',targetAppId:'main',executionChatId:'oc_fixed',executionRootId:'om_root',payload:{}};
it('keeps original wire fingerprint across asynchronous download, duplicate ingress and restart',async()=>{
 const f=fixture(),payload={outcome:'completed',sideEffect:'none',evidence:['receipt'],output:'long result '.repeat(5000)},bytes=Buffer.from(JSON.stringify(payload));
 const wire={...base,payload:{contextArtifact:{messageId:'om_file',key:'file_key',type:'file',name:'result.json',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length}}};
 let release!:()=>void;const download=vi.fn(async(input)=>{await new Promise<void>(r=>{release=r;});writeFileSync(input.savePath,bytes);});
 const transport=new InternalTaskTransport(f.dir,{appId:'main',fixedChatId:'oc_fixed',peers:[{appId:'worker',openId:'ou_worker'}]},{write:async()=>'',download});
 const consumer=new InternalTaskConsumer({getResources:()=>f,hydrateReport:e=>hydrateInternalTaskResult(e,transport,join(f.dir,'hydrated'))});consumers.push(consumer);consumer.start();
 f.inbox.accept(wire,'a'.repeat(64));consumer.notifyAccepted();await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 f.inbox.accept(wire,'a'.repeat(64));consumer.notifyAccepted();expect(f.runtime.snapshot('p')?.tasks.t.result).toBeUndefined();release();
 await vi.waitFor(()=>expect(f.runtime.snapshot('p')?.tasks.t.result?.output).toBe(payload.output));
 expect(download).toHaveBeenCalledTimes(1);expect(new InternalTaskRuntimeStore(f.dir,'main').hasProcessedReport(wire,'a'.repeat(64))).toBe(true);
});
it('readiness listeners observe completed facts and persisted epoch, but ordinary heartbeat does not wake',()=>{
 const f=fixture(),listener=vi.fn((parent:string)=>{expect(f.runtime.readyEpoch(parent)).toBeGreaterThan(initial);});
 const initial=f.runtime.readyEpoch('p')!;f.runtime.onReady(listener);
 expect(f.runtime.acceptReport({...base,eventId:'hb',kind:'HEARTBEAT',seq:1},'a'.repeat(64))).toBe('processed');expect(listener).not.toHaveBeenCalled();expect(f.runtime.readyEpoch('p')).toBe(initial);
 const result={...base,payload:{outcome:'completed',sideEffect:'none',evidence:['proof'],output:'done'}};
 expect(f.runtime.acceptReport(result,'b'.repeat(64))).toBe('processed');expect(listener).toHaveBeenCalledTimes(1);
 expect(f.runtime.acceptReport(result,'b'.repeat(64))).toBe('duplicate');expect(listener).toHaveBeenCalledTimes(1);
});
it('timeout retains cross-parent operation fence and wakes only the expired parent',()=>{
 const f=fixture(),offer=f.runtime.pendingActions('p').find(a=>a.kind==='offer')!;f.runtime.claimOperation(offer);f.runtime.markActionDelivered('p',offer.id);
 const listener=vi.fn();f.runtime.onReady(listener);expect(f.runtime.expireExecutions('p',Date.now()+600_000)).toBe(1);expect(listener).toHaveBeenCalledWith('p');
 f.runtime.transition({kind:'plan',parentTaskId:'other',planRevision:1,eventId:'other-plan',tasks:[{taskId:'renamed',operationId:'op',dependencies:[],producerId:'worker',inputDigest:'i',contractDigest:'c'}]});
 expect(()=>f.runtime.claimOperation(f.runtime.pendingActions('other').find(a=>a.kind==='offer')!)).toThrow('operation_reconciliation_required');
 expect(f.runtime.expireExecutions('p',Date.now()+900_000)).toBe(0);
});

it('write attempted but IM send receipt lost can expire without falsely marking the action delivered',()=>{
 const f=fixture(),action=f.runtime.pendingActions('p').find(a=>a.kind==='offer')!;
 f.runtime.markOfferAttempted('p',action.id);expect(f.runtime.pendingActions('p').some(a=>a.id===action.id)).toBe(true);
 expect(f.runtime.expireExecutions('p',Date.now()+600_000)).toBe(1);
 expect(f.runtime.snapshot('p')?.tasks.t.result?.sideEffect).toBe('unknown');
});
it('exposes downloaded result files to parent recovery without altering canonical facts; missing or tampered files are explicit',async()=>{
 const {internalTaskResultManifest}=await import('../src/services/internal-task-result-manifest.js');
 const f=fixture(),bytes=Buffer.from('delivered result file'),sha256=createHash('sha256').update(bytes).digest('hex');
 const ref={messageId:'om_file',key:'file_key',type:'file',name:'result.txt',sha256,size:bytes.length};
 const report={...base,payload:{outcome:'completed',sideEffect:'none',evidence:['proof'],output:{content:'done',artifacts:[ref]}}};
 const transport=new InternalTaskTransport(f.dir,{appId:'main',fixedChatId:'oc_fixed',peers:[{appId:'worker',openId:'ou_worker'}]},{write:async()=>'',download:async input=>{writeFileSync(input.savePath,bytes);}});
 const directory=join(f.dir,'internal-task-result-artifacts','main',createHash('sha256').update(base.eventId).digest('hex'));
 const hydrated=await hydrateInternalTaskResult(report,transport,directory);f.runtime.acceptReport(hydrated,'a'.repeat(64));
 const facts=f.runtime.executionFacts('p'),before=JSON.stringify(facts);
 const manifest=internalTaskResultManifest(f.dir,'main',facts);
 expect(manifest[0]).toMatchObject({status:'available',sourceRootId:'om_root',taskId:'t',attempt:1,artifact:ref,path:realpathSync(join(directory,'input-artifacts',sha256))});
 writeFileSync(join(directory,'input-artifacts',sha256),'x'.repeat(bytes.length));
 expect(internalTaskResultManifest(f.dir,'main',facts)[0]).toMatchObject({status:'unavailable'});
 expect(internalTaskResultManifest(f.dir,'main',facts)[0]).not.toHaveProperty('path');
 rmSync(join(directory,'input-artifacts',sha256));expect(internalTaskResultManifest(f.dir,'main',facts)[0].status).toBe('unavailable');
 expect(JSON.stringify(f.runtime.executionFacts('p'))).toBe(before);
});
