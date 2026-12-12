import {InternalTaskWorkerInbox} from '../src/services/internal-task-transport.js';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalTaskControl,type InternalTaskCaller} from '../src/core/internal-task-control.js';
import {InternalAgentRegistry} from '../src/services/internal-agent-registry.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {InternalParentWaitStore} from '../src/core/internal-parent-wait.js';
import {exportInternalTaskUsage} from '../src/services/internal-task-usage.js';
import {cmdInternalTask} from '../src/cli/internal-task-command.js';
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
const accepted=Date.parse('2026-12-11T12:00:00Z');
const caller:InternalTaskCaller={appId:'main',sessionId:'session',turnId:'turn',userOpenId:'ou_user',chatId:'oc_original',rootId:'om_original',messageId:'om_message'};
function fixture(){const dir=mkdtempSync(join(tmpdir(),'internal-usage-'));dirs.push(dir);vi.spyOn(Date,'now').mockReturnValue(accepted);
 const registry=new InternalAgentRegistry([{appId:'remote',name:'analysis',hostId:'other',enabled:true,domains:['code'],responsibilities:'analysis',models:['model'],tools:[],skills:[],taskTypes:['analysis'],inputContract:'text',outputContract:'text',originalUserAuth:false}],{hostId:'here',isLocalApp:()=>false});
 for(const agent of registry.list())registry.observe(agent.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime=new InternalTaskRuntimeStore(dir,'main'),control=new InternalTaskControl(dir,'main',registry,runtime);
 const plan=control.execute(caller,{action:'plan',revision:1,tasks:[{taskId:'t',dependencies:[],requirement:{domains:['code'],tools:[],skills:[],taskType:'analysis',originalUserAuth:false},instruction:'analyze',input:'text',acceptance:['proof'],operationKey:'analyze'}]}) as {parentTaskId:string};
 return {dir,control,runtime,parentTaskId:plan.parentTaskId};}
function options(f:ReturnType<typeof fixture>){return{dataDir:f.dir,appId:'main',hostId:'here',parentTaskId:f.parentTaskId,control:f.control,runtime:f.runtime,isLocalApp:()=>false,now:accepted+5000,ledgerDirs:[f.dir],getSession:()=>({larkAppId:'main',cliSessionId:'native-parent'})};}
it('exports authoritative association/timeline but never treats missing ledger as zero requests or zero tokens',async()=>{
 const f=fixture(),wait=new InternalParentWaitStore(f.dir),turn={larkAppId:'main',sessionId:'session',turnId:'turn'},execution={workerGeneration:1,nativeSessionId:'native-parent',nativeTurnId:'native-turn',runtimeBindingId:'binding'};
 wait.prepare({parentTaskId:f.parentTaskId,planRevision:1,turn,execution,origin:{chatId:'oc_original',sourceMessageId:'om_message',requesterOpenId:'ou_user',authContextRef:'host-ref'}},accepted+100);
 wait.confirmTerminal(turn,execution,accepted+200);
 const result=await exportInternalTaskUsage(options(f));expect(result.measurement).toMatchObject({modelCalls:null,zeroWaitTokenProof:'unknown',requestCoverage:'unknown'});
 expect(result.observedTotals).toBeNull();expect(result.timeline.find(p=>p.phase==='waiting')).toMatchObject({from:accepted+200,to:accepted+5000,observedLedgerDeltas:null});
 expect(result.associations.find(a=>a.role==='child')).toMatchObject({appId:'remote',sessionId:null,coverage:'remote_host_summary_not_received'});
 expect(result.nativeWaitBindings[0].execution.nativeTurnId).toBe('native-turn');
});
it('reuses validated deduplicated ledger deltas, excludes other sessions and distinguishes absent price from zero',async()=>{
 const f=fixture();const row={v:2,inputTokenSemantics:'uncached',recordId:'r1',ts:new Date(accepted+1000).toISOString(),larkAppId:'main',sessionId:'session',model:'m',inputTokens:10,outputTokens:2,cacheReadTokens:100,cacheCreateTokens:5,totalInputTokens:10,totalOutputTokens:2};
 writeFileSync(join(f.dir,'usage-2026-12-11.jsonl'),[row,row,{...row,recordId:'other',sessionId:'another-user',inputTokens:999999},{...row,kind:'ownership',recordId:'owned'}].map(r=>JSON.stringify(r)).join('\n'));
 const result=await exportInternalTaskUsage(options(f));expect(result.observedTotals).toEqual({records:1,inputTokens:10,outputTokens:2,cacheReadTokens:100,cacheCreateTokens:5,costCny:null});
 expect(result.measurement.modelCalls).toBeNull();expect(result.associations[0].attribution).toBe('session_window_may_include_other_turns');
});
it('usage RPC remains origin-owner gated and CLI uses the existing attested control path',async()=>{
 const f=fixture();expect(()=>f.control.execute({...caller,userOpenId:'ou_other'},{action:'usage',parentTaskId:f.parentTaskId})).toThrow('owner_mismatch');
 expect(f.control.execute(caller,{action:'usage',parentTaskId:f.parentTaskId})).toMatchObject({parentTaskId:f.parentTaskId});
 const fetch=vi.fn(async(_url,init)=>{expect(JSON.parse(init!.body as string)).toEqual({sessionId:'session',command:{action:'usage',parentTaskId:f.parentTaskId}});return new Response(JSON.stringify({ok:true}));});
 expect(await cmdInternalTask(['usage',f.parentTaskId,'--json'],{context:()=>({sessionId:'session',larkAppId:'main',ipcPort:1234}),fetch:fetch as any,out:vi.fn()})).toBe(0);
});

it('joins local child attempt to its durable worker session/native session without reading another parent',async()=>{
 const f=fixture(),worker=new InternalTaskWorkerInbox(f.dir,'remote');
 const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,taskId:'t',parentTaskId:f.parentTaskId,attempt:1,planRevision:1,seq:1,sourceAppId:'main',targetAppId:'remote',executionChatId:'oc_internal',executionRootId:'om_internal',payload:{}};
 worker.acceptControl(offer,'a'.repeat(64));const [claim]=worker.claimOffers();worker.completeStart(claim);
 const result=await exportInternalTaskUsage({...options(f),isLocalApp:()=>true,getSession:id=>({larkAppId:id==='session'?'main':'remote',cliSessionId:id==='session'?'native-parent':'native-child'})});
 expect(result.associations.find(a=>a.role==='child')).toMatchObject({appId:'remote',taskId:'t',attempt:1,planRevision:1,sessionId:claim.sessionId,nativeSessionId:'native-child',coverage:'ledger_observation_only'});
 const unavailable=await exportInternalTaskUsage({...options(f),isLocalApp:()=>{throw new Error('internal_source_host_unavailable');}});
 expect(unavailable.warnings).toContain('deployment_unavailable:remote');
 expect(unavailable.associations.find(a=>a.role==='parent')).toMatchObject({deployment:'local',nativeSessionId:'native-parent'});
 expect(unavailable.associations.find(a=>a.role==='child')).toMatchObject({deployment:'unknown',sessionId:null,coverage:'deployment_unknown',observedLedgerDeltas:null});
});
it('merges metadata-only remote host checkpoints once without a parent wake, credentials or model-call inference',async()=>{
 const f=fixture(),remoteDir=mkdtempSync(join(tmpdir(),'remote-host-usage-'));dirs.push(remoteDir);
 const {collectInternalWorkerUsage}=await import('../src/services/internal-task-usage.js');
 const worker=new InternalTaskWorkerInbox(remoteDir,'remote');
 const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,taskId:'t',parentTaskId:f.parentTaskId,attempt:1,planRevision:1,seq:1,sourceAppId:'main',targetAppId:'remote',executionChatId:'oc_internal',executionRootId:'om_internal',payload:{}};
 worker.acceptControl(offer,'a'.repeat(64));const [claim]=worker.claimOffers();worker.completeStart(claim);
 writeFileSync(join(remoteDir,'usage-2026-12-11.jsonl'),JSON.stringify({v:2,inputTokenSemantics:'uncached',recordId:'r1',ts:new Date(accepted+1000).toISOString(),larkAppId:'remote',sessionId:claim.sessionId,model:'m',inputTokens:20,outputTokens:4,cacheReadTokens:200,cacheCreateTokens:0,costCny:0.01}));
 const summary=await collectInternalWorkerUsage({hostId:'remote-host',appId:'remote',sessionId:claim.sessionId,nativeSessionId:'native-remote',createdAt:new Date(accepted).toISOString(),now:accepted+2000,ledgerDirs:[remoteDir]});
 expect(summary.observed?.inputTokens).toBe(20);worker.queueUsage(claim.sessionId,summary);
 const wire=worker.pendingReports().find(r=>r.kind==='USAGE')!;
 expect(JSON.stringify(wire)).not.toContain(remoteDir);expect(summary.modelCalls).toBeNull();
 f.runtime.bindExecutionRoute(f.parentTaskId,'t',1,1,{producerId:'remote',chatId:'oc_internal',rootId:'om_internal'});
 const epoch=f.runtime.readyEpoch(f.parentTaskId),listener=vi.fn();f.runtime.onReady(listener);
 expect(f.runtime.acceptReport(wire,'b'.repeat(64))).toBe('processed');expect(f.runtime.acceptReport(wire,'b'.repeat(64))).toBe('duplicate');
 expect(listener).not.toHaveBeenCalled();expect(f.runtime.readyEpoch(f.parentTaskId)).toBe(epoch);
 const result=await exportInternalTaskUsage(options(f));expect(result.observedTotals?.inputTokens).toBe(20);expect(result.observedTotals?.records).toBe(1);
 expect(result.associations.find(a=>a.role==='child')).toMatchObject({sessionId:claim.sessionId,nativeSessionId:'native-remote',coverage:'remote_host_observation_only'});
 const migrated=await exportInternalTaskUsage({...options(f),isLocalApp:()=>{throw new Error('internal_source_host_unavailable');}});
 expect(migrated.associations.find(a=>a.role==='child')).toMatchObject({deployment:'unknown',observedLedgerDeltas:{inputTokens:20}});
 expect(migrated.observedTotals).toEqual(result.observedTotals);
 expect(f.runtime.acceptReport({...wire,eventId:'forged',payload:{...wire.payload,credential:'forbidden'}},'c'.repeat(64))).toBe('rejected');
 expect(f.runtime.acceptReport({...wire,eventId:'wrong-producer',sourceAppId:'other'},'d'.repeat(64))).toBe('rejected');
 expect(f.runtime.acceptReport({...wire,eventId:'later-missing',payload:{...summary,snapshotAt:summary.snapshotAt+1,coverage:'unavailable',observed:null}},'e'.repeat(64))).toBe('processed');
 expect((await exportInternalTaskUsage(options(f))).observedTotals?.inputTokens).toBe(20);
});
it('bounds producer usage checkpoints and does not turn missing ledger into a zero observation',async()=>{
 const f=fixture(),worker=new InternalTaskWorkerInbox(f.dir,'remote');
 expect(worker.claimUsageCheckpoint('s',1000)).toBe(true);expect(worker.claimUsageCheckpoint('s',2000)).toBe(false);
 for(const time of [61000,121000,181000])expect(worker.claimUsageCheckpoint('s',time)).toBe(true);
 expect(worker.claimUsageCheckpoint('s',241000)).toBe(false);
 const {collectInternalWorkerUsage}=await import('../src/services/internal-task-usage.js');
 const summary=await collectInternalWorkerUsage({hostId:'remote-host',appId:'remote',sessionId:'s',createdAt:new Date(accepted).toISOString(),now:accepted+1000,ledgerDirs:[f.dir]});
 expect(summary.observed).toBeNull();expect(summary.requestCoverage).toBe('unknown');expect(summary.modelCalls).toBeNull();
});
