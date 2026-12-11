import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InternalTaskControl } from '../src/core/internal-task-control.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalParentWaitStore } from '../src/core/internal-parent-wait.js';
import { InternalAgentRegistry } from '../src/services/internal-agent-registry.js';
import { InternalParentExecutionAuthority, internalParentControlContinuation } from '../src/services/internal-parent-execution-authority.js';
import { cmdCurrentInternalExecution, CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA } from '../src/cli/current-execution.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(cold=false){
 const dataDir=mkdtempSync(join(tmpdir(),'parent-identity-'));dirs.push(dataDir);
 const registry=new InternalAgentRegistry([{appId:'worker',name:'worker',hostId:'host',enabled:true,domains:['code'],responsibilities:'code',models:['model'],tools:[],skills:[],taskTypes:['code'],inputContract:'text',outputContract:'text',originalUserAuth:true}],{hostId:'host',isLocalApp:()=>true});
 for(const agent of registry.list())registry.observe(agent.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime=new InternalTaskRuntimeStore(dataDir,'main'),control=new InternalTaskControl(dataDir,'main',registry,runtime),wait=new InternalParentWaitStore(dataDir);
 const caller={appId:'main',sessionId:'source',turnId:'om_original',userOpenId:'ou_original',userUnionId:'on_original',verifiedEmail:'person@example.test',chatId:'oc_original',rootId:'om_root',messageId:'om_original',replyMode:'thread' as const};
 const result=control.execute(caller,{action:'plan',revision:1,tasks:[{taskId:'task',dependencies:[],requirement:{domains:['code'],tools:[],skills:[],taskType:'code',originalUserAuth:false},instruction:'code',input:{},acceptance:['done'],operationKey:'analysis'}]}) as {parentTaskId:string};
 const turn={larkAppId:'main',sessionId:'source',turnId:'om_original',dispatchAttempt:1};
 const native={workerGeneration:1,nativeSessionId:'native',nativeTurnId:'native-turn',runtimeBindingId:'binding'};
 wait.prepare({parentTaskId:result.parentTaskId,planRevision:1,turn,origin:{chatId:caller.chatId,rootMessageId:caller.rootId,sourceMessageId:caller.messageId,requesterOpenId:caller.userOpenId,authContextRef:`internal-parent:${result.parentTaskId}`},execution:native});
 wait.confirmTerminal(turn,native);const wake=wait.queueWake(turn,'join').wake!;wait.claimWake(turn,wake.stableTurnId);wait.recordWakeAcceptance(turn,wake.stableTurnId,{sessionId:cold?'cold-session':'source',workerGeneration:3});
 const options={dataDir,secret:'secret',hostId:'host',appId:'main',control,runtime,wait};
 const service=new InternalParentExecutionAuthority(options),executor={appId:'main',sessionId:cold?'cold-session':'source',turnId:wake.stableTurnId,workerGeneration:3};
 return{service,options,executor,control,runtime,caller,wait,turn,parent:result.parentTaskId};
}
describe('parent native wake identity continuation',()=>{
 it('restores original verified caller and auth domain, not synthetic wake source; survives host restart',()=>{
  const f=fixture();expect(f.service.resolve(f.executor)).toMatchObject({status:'verified',origin:{appId:'main',userOpenId:'ou_original',userUnionId:'on_original',verifiedEmail:'person@example.test',turnId:'om_original'},executor:{turnId:f.executor.turnId,workerGeneration:3}});
  expect(new InternalParentExecutionAuthority(f.options).resolve(f.executor)).toMatchObject({status:'verified',executor:{workerGeneration:3}});
  expect(f.service.resolve({...f.executor,workerGeneration:4})?.status).toBe('blocked');
 });
 it('prefix alone is no proof and an ordinary turn is unchanged',()=>{
  const f=fixture();expect(f.service.resolve({...f.executor,turnId:'trg_runas_internal_forged'})?.status).toBe('blocked');
  expect(f.service.resolve({...f.executor,turnId:'om_user'})).toBeUndefined();
  expect(f.service.resolve({...f.executor,sessionId:'other'})?.status).toBe('blocked');
 });
 it('continues only the frozen parent under an exact live executor',()=>{
  const f=fixture(), proof=f.service.resolve(f.executor);
  expect(internalParentControlContinuation(proof,f.executor,{action:'status',parentTaskId:f.parent})).toMatchObject({parentTaskId:f.parent,caller:{appId:'main',userOpenId:'ou_original',turnId:'om_original'}});
  expect(internalParentControlContinuation(proof,f.executor,{action:'status',parentTaskId:'other'})).toBeUndefined();
  expect(internalParentControlContinuation(proof,{...f.executor,workerGeneration:99},{action:'status',parentTaskId:f.parent})).toBeUndefined();
  expect(internalParentControlContinuation(proof,f.executor,{action:'plan',revision:1,tasks:[]})).toBeUndefined();
  expect(internalParentControlContinuation(proof,f.executor,{action:'agents'})).toBeDefined();
 });
 it('self replan must advance the exact continuation; runtime-only or external revision remains denied',()=>{
  const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
  f.control.execute(f.caller,{action:'plan',parentTaskId:f.parent,revision:2,tasks:[f.control.task(f.parent,1,'task')!.spec]});
  expect(f.service.resolve(f.executor)?.status).toBe('blocked');
  expect(()=>f.wait.advanceContinuationRevision(f.turn,f.executor.turnId,{sessionId:'wrong',workerGeneration:3},1,2)).toThrow();
  f.wait.advanceContinuationRevision(f.turn,f.executor.turnId,{sessionId:f.executor.sessionId,workerGeneration:3},1,2);
  expect(f.service.resolve(f.executor)).toMatchObject({status:'verified',planRevision:2});
  expect(()=>f.wait.advanceContinuationRevision(f.turn,f.executor.turnId,{sessionId:f.executor.sessionId,workerGeneration:3},1,2)).toThrow();
 });
 it('isolates an unrelated corrupt wait without treating it as authority',()=>{
  const f=fixture();writeFileSync(join(f.options.dataDir,'internal-parent-wait-v1',`${'f'.repeat(64)}.json`),'{broken');
  expect(f.service.resolve(f.executor)?.status).toBe('verified');
 });
 it('cancel invalidates cached proof immediately',()=>{
  const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
  f.control.execute(f.caller,{action:'cancel',parentTaskId:f.parent,requestId:'cancel'});
  expect(f.service.resolve(f.executor)?.status).toBe('blocked');
 });
 it('delivery retires identity and cannot be confused with an open continuation',()=>{
  const f=fixture();f.wait.markDelivered(f.turn,{chatId:f.caller.chatId,rootMessageId:f.caller.rootId,messageId:'sent'});
  expect(f.service.resolve(f.executor)?.status).toBe('blocked');
 });
});
describe('execution internal CLI JSON boundary',()=>{
 it('returns live parent proof through the separate schema',async()=>{
  const f=fixture();const doc={schema:CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA,larkAppId:'main',sessionId:'source',turnId:f.executor.turnId,workerGeneration:3,status:'internal',authority:f.service.resolve(f.executor)};
  const output:string[]=[];expect(await cmdCurrentInternalExecution(['internal','--json'],()=>({ipcPort:1234,sessionId:'source',larkAppId:'main'}),{fetchImpl:async()=>new Response(JSON.stringify(doc)),write:t=>output.push(t)})).toBe(0);
  expect(JSON.parse(output[0])).toEqual(doc);
 });
 it('fails closed for missing context, unsupported extra actor args, or host blocked proof',async()=>{
  const output:string[]=[];expect(await cmdCurrentInternalExecution(['internal','--json','--user','other'],()=>{throw new Error('must not resolve')},{write:t=>output.push(t)})).toBe(2);
  expect(JSON.parse(output[0])).toMatchObject({status:'blocked'});
  const doc={schema:CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA,larkAppId:'main',sessionId:'source',turnId:'wake',workerGeneration:3,status:'internal',authority:{schema:'botmux.internal-task-authority.v1',status:'blocked',reason:'origin_unverified'}};
  expect(await cmdCurrentInternalExecution(['internal','--json'],()=>({ipcPort:1234,sessionId:'source',larkAppId:'main'}),{fetchImpl:async()=>new Response(JSON.stringify(doc)),write:()=>{}})).toBe(2);
 });
});


describe('cold native parent identity lineage',()=>{
 it.each([false,true])('keeps original identity across a second park/wake; forged edge=%s',forged=>{
  const f=fixture(true);expect(f.service.resolve(f.executor)?.status).toBe('verified');
  const first=f.wait.read(f.turn)!;
  const turn={larkAppId:'main',sessionId:'cold-session',turnId:forged?'trg_runas_internal_forged':f.executor.turnId};
  const execution={workerGeneration:3,nativeSessionId:'native-cold',nativeTurnId:'cold-turn',runtimeBindingId:'cold-binding'};
  f.wait.prepare({parentTaskId:f.parent,planRevision:1,turn,origin:first.origin,execution});
  f.wait.confirmTerminal(turn,execution);const wake=f.wait.queueWake(turn,'again').wake!;
  f.wait.claimWake(turn,wake.stableTurnId);f.wait.recordWakeAcceptance(turn,wake.stableTurnId,{sessionId:'second-cold',workerGeneration:4});
  const executor={appId:'main',sessionId:'second-cold',turnId:wake.stableTurnId,workerGeneration:4};
  const result=new InternalParentExecutionAuthority(f.options).resolve(executor);
  if(forged)expect(result?.status).toBe('blocked');else expect(result).toMatchObject({status:'verified',origin:{sessionId:'source',turnId:'om_original',userOpenId:'ou_original'}});
 });
});
