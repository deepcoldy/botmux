import { loopbackFetchImpl } from '../src/core/loopback-fetch.js';
import { startSessionProtectedHttpEgressHost } from '../src/core/protected-http-egress-host.js';
import { startProtectedLocalServiceLoopbackBridge } from '../src/core/protected-http-egress-loopback.js';
import { normalizeProtectedHttpEgressPolicy, protectedHttpEgressPolicyDigest } from '../src/core/protected-http-egress.js';
import { bytedcliLoopbackServices } from '../src/core/bytedcli-protected-loopback.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProtectedLoopbackProxyAttestation, PROTECTED_LOOPBACK_ATTESTATION_HEADER } from '../src/core/protected-loopback-attestation.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import {request as httpRequest} from 'node:http';
import { spawnTsEval } from './helpers/ts-runner.js';
import { BYTEDCLI_EXEC_SCHEMA } from '../src/cli/bytedcli-exec-protocol.js';
import {parseBytedcliOperationPolicy} from '../src/core/bytedcli-operation-policy-config.js';
let ipc: IpcServerHandle | undefined;
import {readProcessStartIdentity} from '../src/utils/process-identity.js';
afterEach(async () => { await ipc?.close(); ipc = undefined;vi.restoreAllMocks(); });

describe('broker missing actor authorization',()=>{
  const writeArgv=['codebase','mr','close','42','--repo','ns/repo'];
  function authFixture(options:{error?:string;outcome?:string;personal?:boolean;status?:string;throws?:boolean;staleAfter?:boolean}={}){
    let executed=0,asked=0,stale=false;
    const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'turn-A',workerGeneration:1,
      dispatchAttempt:0,policyFingerprint:'p',executionIdentity:'actor',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},
      ...(options.personal===false?{}:{personalAuthOpenId:'ou_A'}),current:()=>stale?'execution_stale':undefined,recheck:async()=>stale?'execution_stale':undefined};
    const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),
      requestActorAuthorization:async(input:any)=>{
        expect(input.authority).toBe(authority);expect(input.signal.aborted).toBe(false);asked++;
        if(options.throws)throw new Error('https://secret.example/?token=private');
        if(options.staleAfter)stale=true;
        return {status:options.status??'delivered',message:'https://secret.example/?token=private'};
      },
      executor:{execute:async r=>{executed++;return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,
        effectiveIdentity:{kind:'none'},outcome:options.outcome??'rejected',stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:options.error??'actor_auth_required'};},retireSession:async()=>{},close:async()=>{}}} as any);
    return {broker,asked:()=>asked,executed:()=>executed};
  }
  it('requests the frozen actor card while preserving the refusal and never replaying the write',async()=>{
    const f=authFixture();ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
    const result=await (await post({...body,argv:writeArgv})).json();
    expect(f.asked()).toBe(1);expect(f.executed()).toBe(1);
    expect(result).toMatchObject({outcome:'rejected',errorCode:'actor_auth_required',exitCode:77});
    expect(Buffer.from(result.stderrBase64,'base64').toString()).toContain('authorization=delivered');
    expect([JSON.stringify(result),Buffer.from(result.stdoutBase64,'base64').toString(),Buffer.from(result.stderrBase64,'base64').toString()].join('\n'))
      .not.toMatch(/secret|token=|https:/);
  });
  it.each([{personal:false},{error:'authorization_revoked'},{error:'actor_identity_unverified'},{error:'machine_auth_required'},
    {outcome:'write_outcome_unknown'}])('does not request personal authorization for %j',async options=>{
    const f=authFixture(options);ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
    await (await post({...body,argv:writeArgv})).json();expect(f.asked()).toBe(0);
  });
  it('delivery failure preserves the missing-auth refusal without leaking provider details',async()=>{
    const f=authFixture({throws:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
    const result=await (await post({...body,argv:writeArgv})).json();
    expect(f.asked()).toBe(1);expect(result).toMatchObject({outcome:'rejected',errorCode:'actor_auth_required'});
    expect(Buffer.from(result.stderrBase64,'base64').toString()).toContain('authorization=unavailable');
    expect(Buffer.from(result.stderrBase64,'base64').toString()).not.toMatch(/secret|token=|https:/);
  });
  it('turn replacement during authorization does not publish an old result into its successor',async()=>{
    const f=authFixture({staleAfter:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
    expect(await (await post({...body,argv:writeArgv})).json()).toMatchObject({outcome:'rejected',errorCode:'execution_stale'});
  });
});
const body = { schema: BYTEDCLI_EXEC_SCHEMA, sessionId: 's-broker', requestId: 'r-1', argv: ['codebase','repo','list','--json'] };
async function post(value: unknown, extraHeaders: Record<string,string> = {}) {
  return fetch(`http://127.0.0.1:${ipc!.port}/api/bytedcli-exec`, { method:'POST', headers:{'content-type':'application/json', ...extraHeaders}, body:JSON.stringify(value) });
}
describe('credential-free broker HTTP boundary', () => {
  it('loads native command declarations before dispatch and returns their frozen proof',async()=>{
    const policy=parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',cliVersion:'0.199.0',catalogVersion:'2026-11-27.2',rules:{},
      customCommands:[{path:['codebase','repo','list'],rule:'machine',parameters:{flags:[{name:'--include-archived',type:'boolean'}],positionals:[]},effect:'read'}]})!;
    const operations:any[]=[];
    const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'turn',workerGeneration:1,
      dispatchAttempt:0,policyFingerprint:'policy',executionIdentity:'machine',operationPolicy:Object.freeze({globalRevision:'test',botPolicy:policy}),recheck:async()=>undefined};
    const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),executor:{execute:async(request:any)=>{
      operations.push(request.operation);return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:request.requestId,operationId:request.operation.id,
        operationEffect:request.operation.effect,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0};
    },retireSession:async()=>{},close:async()=>{}}} as any);
    ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
    const response=await (await post({...body,argv:['codebase','repo','list','--include-archived']})).json();
    expect(response).toMatchObject({outcome:'completed',operationEffect:'read',commandDeclarations:policy.customCommands});
    expect(operations).toHaveLength(1);expect(operations[0]).toMatchObject({execution:'isolated-native',effect:'read'});
    expect(await (await post({...body,requestId:'invalid',argv:['codebase','repo','list','--extra']})).json())
      .toMatchObject({outcome:'rejected',errorCode:'unsupported_operation'});
    expect(operations).toHaveLength(1);
  });
  it('gives a safe broker refusal through the narrow outer-auth aperture', async () => {
    ipc = await startIpcServer({ port:0, host:'127.0.0.1', authRequired:true });
    const response = await post(body);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ schema:BYTEDCLI_EXEC_SCHEMA, errorCode:'execution_unverified', stdoutBase64:'' });
  });
  it('refuses caller-owned identity fields before any execution', async () => {
    ipc = await startIpcServer({ port:0, host:'127.0.0.1', authRequired:true });
    const response = await post({...body, actor:{email:'owner@example.com'}, HOME:'/tmp/evil', pid:process.pid });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({errorCode:'invalid_request'});
  });
});

function fixture(options:{blocked?:boolean;wait?:boolean;maxPreauth?:number;machine?:boolean; relay?:boolean; deadlineMs?:number}={}) {
  const audit: any[] = [];
  let calls=0,aborted=false;let started!:()=>void;const entered=new Promise<void>(r=>started=r);
  const authority:any={daemonBootId:'boot',botAppId:'cli_broker',sessionId:'s-broker',turnId:'turn-A',identityTurnId:'A',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'frozen',
    executionIdentity:options.machine?'machine':'actor',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},recheck:async()=>options.blocked?'policy_changed':undefined};
  const relaySession:any={workerGeneration:1,worker:{pid:123,killed:false},protectedLoopbackProxyAttestation:{secret:'ab'.repeat(32),workerGeneration:1},managedTurnOrigin:{turnId:'turn-A'}};
  const broker=new BytedcliBroker({audit: { append: async record => { audit.push(record); } },findSession:id=>options.relay&&id==='s-broker'?relaySession:undefined,deadlineMs:options.deadlineMs??1000,maxPreauth:options.maxPreauth,authority:async(sid,peer)=>sid==='s-broker'&&peer.pid===(options.relay?321:process.pid)?{ok:true,authority}:{ok:false,errorCode:'execution_unverified'},
    executor:{execute:async request=>{
      calls++;started();if(options.wait)await new Promise<void>(resolve=>{request.signal!.addEventListener('abort',()=>{aborted=true;resolve();},{once:true});});
      return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:request.requestId,operationId:request.operation.id,effectiveIdentity:{kind:options.machine?'machine':'actor',accountFingerprint:'sha256:broker-account'},outcome:'completed',stdoutBase64:'b2sK',stderrBase64:'',exitCode:0};
    },retireSession:async()=>{},close:async()=>{}}});
  return {broker,entered,calls:()=>calls,aborted:()=>aborted,audit};
}
it('rechecks frozen authority immediately before a write can reach upstream',async()=>{
  const f=fixture({blocked:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const response=await post({...body,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','demo']});
  expect(f.calls()).toBe(0);expect(await response.json()).toMatchObject({errorCode:'policy_changed',outcome:'rejected'});
  expect(f.audit).toHaveLength(1);
  expect(f.audit[0]).toMatchObject({ phase: 'result', sessionId: 's-broker', executionIdentity: 'none', success: false, errorCode: 'policy_changed' });
});
it('independently refuses a foreign socket process even with known routing',async()=>{
  const f=fixture();ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const child=spawnTsEval(`const response=await fetch('http://127.0.0.1:${ipc.port}/api/bytedcli-exec',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}}); console.log(await response.text());`,{stdio:['ignore','pipe','pipe']});
  const text=await new Promise<string>((resolve,reject)=>{let output='';child.stdout!.on('data',b=>output+=b);child.once('error',reject);child.once('close',()=>resolve(output));});
  expect(JSON.parse(text)).toMatchObject({errorCode:'execution_unverified'});expect(f.calls()).toBe(0);
});
it('does not cancel a normal completed request body',async()=>{
  const f=fixture();ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const response=await post(body);expect(await response.json()).toMatchObject({outcome:'completed',stdoutBase64:'b2sK'});expect(f.calls()).toBe(1);expect(f.aborted()).toBe(false);
});
it('hard deadline cancels provider work and marks an in-flight write unknown',async()=>{
  const f=fixture({wait:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const pending=post({...body,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','demo']});
  await f.entered;const response=await pending;
  expect(await response.json()).toMatchObject({outcome:'write_outcome_unknown',errorCode:'write_outcome_unknown',failureCode:'timeout'});expect(f.aborted()).toBe(true);
});
it('unknown hard deadline projects unknown effect and actor identity over the real HTTP route',async()=>{
  const f=fixture({wait:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const pending=post({...body,argv:['unreviewed','mutate','--force']});await f.entered;
  expect(await (await pending).json()).toMatchObject({operationEffect:'unknown',effectiveIdentity:{kind:'actor'},outcome:'write_outcome_unknown',errorCode:'write_outcome_unknown'});
  expect(f.calls()).toBe(1);expect(f.aborted()).toBe(true);
});
it('post-result authority recheck keeps the pre-override code and verified upstream diagnostics',async()=>{
  let rechecks=0;
  const authority:any={daemonBootId:'boot',botAppId:'cli_broker',sessionId:'s-broker',turnId:'turn-A',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'frozen',
    executionIdentity:'actor',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},
    recheck:async()=>{rechecks++;return rechecks>=2?'binding_changed':undefined;}};
  const upstream={httpStatus:403,businessCode:'ACCESS_DENIED',logId:'post-result-log'};
  const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),
    executor:{execute:async(request:any)=>({schema:BYTEDCLI_EXEC_SCHEMA,requestId:request.requestId,operationId:request.operation.id,
      effectiveIdentity:{kind:'actor'},outcome:'write_outcome_unknown',stdoutBase64:'',stderrBase64:'',exitCode:77,
      errorCode:'write_outcome_unknown',failureCode:'upstream_failed',upstream}),retireSession:async()=>{},close:async()=>{}}} as any);
  ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
  const response=await post({...body,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','demo']});
  expect(await response.json()).toMatchObject({outcome:'write_outcome_unknown',errorCode:'write_outcome_unknown',failureCode:'binding_changed',upstream});
});
it('hard deadline during post-result recheck retains the settled upstream',async()=>{
  let rechecks=0; let releaseRecheck:()=>void=()=>{}; let enterSecond:()=>void=()=>{};
  const secondRecheck=new Promise<void>(resolve=>{releaseRecheck=resolve;});
  const secondEntered=new Promise<void>(resolve=>{enterSecond=resolve;});
  const upstream={httpStatus:502,logId:'deadline-overlap-log'};
  const authority:any={daemonBootId:'boot',botAppId:'cli_broker',sessionId:'s-broker',turnId:'turn-A',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'frozen',
    executionIdentity:'actor',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},
    recheck:async()=>{rechecks++;if(rechecks===1)return undefined;enterSecond();await secondRecheck;return undefined;}};
  const broker=new BytedcliBroker({deadlineMs:2000,authority:async()=>({ok:true,authority}),
    executor:{execute:async(request:any)=>({schema:BYTEDCLI_EXEC_SCHEMA,requestId:request.requestId,operationId:request.operation.id,
      effectiveIdentity:{kind:'actor'},outcome:'write_outcome_unknown',stdoutBase64:'',stderrBase64:'',exitCode:77,
      errorCode:'write_outcome_unknown',failureCode:'upstream_failed',upstream}),retireSession:async()=>{},close:async()=>{}}} as any);
  ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
  try{
    const responsePromise=post({...body,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','demo']});
    await secondEntered;
    const response=await responsePromise;
    expect(response.status).toBe(408);
    expect(await response.json()).toMatchObject({outcome:'write_outcome_unknown',errorCode:'write_outcome_unknown',failureCode:'timeout',upstream});
  }finally{releaseRecheck();}
},15000);
it('session retirement aborts a request waiting inside the executor',async()=>{
  // This case owns cancellation through retirement; do not let the fixture's
  // 1s deadline (used by the deadline cases above) win before the executor starts.
  // A signed relay peer also keeps the host's process/socket scan latency out of
  // this lifecycle assertion while preserving the real HTTP and broker path.
  const f=fixture({wait:true,relay:true,deadlineMs:60_000});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const token=createProtectedLoopbackProxyAttestation('ab'.repeat(32),{sessionId:'s-broker',serviceId:'bytedcli-exec',workerGeneration:1,turnId:'turn-A',peer:{pid:321,procStart:'123456'},method:'POST',path:'/api/bytedcli-exec',headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify(body))});
  const pending=post(body,{[PROTECTED_LOOPBACK_ATTESTATION_HEADER]:token});
  const executorEntered=await Promise.race([f.entered.then(()=>true),pending.then(()=>false)]);
  if(!executorEntered){
    const response=await pending;throw new Error(`executor was not entered: HTTP ${response.status} ${await response.text()}`);
  }
  await ipc.retireBytedcliSession('s-broker');
  const response=await pending;expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({outcome:'rejected',errorCode:'cancelled'});expect(f.aborted()).toBe(true);
});

it('production route refuses an active strict worker with no actual containment record',async()=>{
  const ds:any={session:{sessionId:'s-broker',status:'active',backendType:'pty'},larkAppId:'cli_broker',chatId:'oc_broker',workerGeneration:7,
    worker:{pid:process.pid,killed:false},localProcessAttestation:{backendType:'pty',workerGeneration:7,cliPid:process.pid,cliProcStart:readProcessStartIdentity(process.pid)},
    managedTurnOrigin:{capability:'ca'.repeat(32),turnId:'current',preexistingProcessIdentities:[`${process.pid}:${readProcessStartIdentity(process.pid)}`]}};
  vi.spyOn(await import('../src/core/worker-pool.js'),'findActiveBySessionId').mockReturnValue(ds);
  vi.spyOn(await import('../src/bot-registry.js'),'getBot').mockReturnValue({config:{larkAppId:'cli_broker',triggerUserAuth:{enabled:true,tools:['bytedcli'],bytecloudExecution:'read-machine-write-actor'}}} as any);
  const lookup=vi.spyOn(await import('../src/im/lark/identity-cache.js'),'resolveVerifiedUserIdentity');
  ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true});
  expect(await (await post(body)).json()).toMatchObject({errorCode:'broker_containment_unavailable'});expect(lookup).not.toHaveBeenCalled();
});

it('cancels only when an unfinished response socket is closed',async()=>{
  const f=fixture({wait:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const controller=new AbortController();const pending=fetch(`http://127.0.0.1:${ipc.port}/api/bytedcli-exec`,{method:'POST',body:JSON.stringify(body),signal:controller.signal}).catch(()=>undefined);
  await f.entered;controller.abort();await pending;
  for(let i=0;i<100&&!f.aborted();i++)await new Promise(r=>setTimeout(r,5));
  expect(f.aborted()).toBe(true);
});

it('bounds preauth request ownership while an earlier body stalls',async()=>{
  const f=fixture({maxPreauth:1});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const stalled=httpRequest({hostname:'127.0.0.1',port:ipc.port,path:'/api/bytedcli-exec',method:'POST'});stalled.on('error',()=>{});stalled.write('{');
  try{await new Promise(r=>setTimeout(r,20));const response=await post(body);expect(response.status).toBe(503);expect(await response.json()).toMatchObject({errorCode:'busy'});expect(f.calls()).toBe(0);}
  finally{stalled.destroy();}
});
it('rejects an oversized HTTP body before peer/credential admission',async()=>{
  const f=fixture();ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
  const response=await fetch(`http://127.0.0.1:${ipc.port}/api/bytedcli-exec`,{method:'POST',body:' '.repeat(3*1024*1024+1)});
  expect(response.status).toBe(413);expect(await response.json()).toMatchObject({errorCode:'input_limit'});expect(f.calls()).toBe(0);
});

it('keeps a known pre-dispatch executor rejection rejected after authority withdrawal',async()=>{
 let withdrawn=false;const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'t',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'p',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},recheck:async()=>withdrawn?'policy_changed':undefined};
 const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),executor:{execute:async r=>{withdrawn=true;return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,effectiveIdentity:{kind:'none'},outcome:'rejected',stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'actor_auth_required'};},retireSession:async()=>{},close:async()=>{}}});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 const response=await post({...body,argv:['codebase','mr','close','42','--repo','ns/repo']});
 expect(await response.json()).toMatchObject({outcome:'rejected',errorCode:'policy_changed'});
});

it.each(['completed','rejected'] as const)('preserves write safety when post-result recheck throws after %s',async outcome=>{
 let finished=false,writes=0;const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'t',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'p',actor:{verifiedEmail:'a@example.com',credentialOpenId:'ou_A',source:'local'},recheck:async()=>{if(finished)throw new Error('provider failure');}};
 const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),executor:{execute:async r=>{finished=true;if(outcome==='completed')writes++;return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,effectiveIdentity:{kind:outcome==='completed'?'actor':'none'},outcome,stdoutBase64:'',stderrBase64:'',exitCode:outcome==='completed'?0:77,...(outcome==='rejected'?{errorCode:'actor_auth_required' as const}:{})};},retireSession:async()=>{},close:async()=>{}}});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 const response=await post({...body,argv:['codebase','mr','close','42','--repo','ns/repo']});
 expect(writes).toBe(outcome==='completed'?1:0);
 expect(await response.json()).toMatchObject(outcome==='completed'?{outcome:'write_outcome_unknown',effectiveIdentity:{kind:'actor'},errorCode:'write_outcome_unknown'}:{outcome:'rejected'});
});
it('admits a successor generation after retiring the same session',async()=>{
 let generation=1;
 const broker=new BytedcliBroker({currentWorkerGeneration:()=>generation,
  authority:async()=>({ok:true,authority:{daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'t',workerGeneration:generation,dispatchAttempt:0,policyFingerprint:'p',recheck:async()=>undefined}}),
  executor:{execute:async (r:any)=>({schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0}),retireSession:async()=>{},close:async()=>{}}} as any);
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 expect((await (await post(body)).json()).outcome).toBe('completed');
 await ipc.retireBytedcliSession('s-broker',1);generation=2;
 expect((await (await post({...body,requestId:'generation-2'})).json()).outcome).toBe('completed');
});
it('does not let an old close callback cancel a successor generation request',async()=>{
 let generation=2,started!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);let aborted=false;
 const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'t',workerGeneration:2,dispatchAttempt:0,policyFingerprint:'p',recheck:async()=>undefined};
 const broker=new BytedcliBroker({currentWorkerGeneration:()=>generation,authority:async()=>({ok:true,authority}),executor:{execute:async r=>{r.signal!.addEventListener('abort',()=>aborted=true,{once:true});started();await gate;return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0};},retireSession:async()=>{},close:async()=>{}}} as any);
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 const pending=post(body);await entered;const retired=ipc.retireBytedcliSession('s-broker',1);
 await new Promise(r=>setTimeout(r,20));const cancelledSuccessor=aborted;release();await retired;
 const result=await (await pending).json();expect(cancelledSuccessor).toBe(false);expect(result.outcome).toBe('completed');
});
it.each(['retire','close'] as const)('joins pending authority even when executor %s cleanup rejects',async method=>{
 let started!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
 const cleanupError=new Error('cleanup failed');let cleanupCalls=0;
 const cleanup=async()=>{if(cleanupCalls++===0)throw cleanupError;};
 const broker=new BytedcliBroker({currentWorkerGeneration:()=>1,authority:async(_sid,_peer,_operation,context)=>{
  context!.freezeGeneration!(1);started();await gate;return {ok:false,errorCode:'cancelled'};
 },executor:{execute:async()=>{throw new Error('must not execute');},retireSession:cleanup,close:cleanup}});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 const pending=post(body);await entered;let settled=false;
 const stop=(method==='retire'?broker.retireSession('s-broker',1):broker.close()).then(()=>{settled=true;return undefined;},error=>{settled=true;return error;});
 await new Promise(r=>setTimeout(r,15));const premature=settled;release();
 const result=await stop;await pending;
 expect(premature).toBe(false);expect(result).toBe(cleanupError);
});

it('broker deadlines preserve frozen machine write identity before executor settlement',async()=>{
 const f=fixture({wait:true,machine:true});ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
 const pending=post({...body,argv:['codebase','mr','close','1','--repo','ns/repo']});await f.entered;
 const result=await (await pending).json();expect(result).toMatchObject({outcome:'write_outcome_unknown',effectiveIdentity:{kind:'machine'},stdoutBase64:''});
});
it('broker post-result revocation preserves machine write identity and account fingerprint',async()=>{
 let finished=false;const authority:any={daemonBootId:'boot',botAppId:'app',sessionId:'s-broker',turnId:'t',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'p',executionIdentity:'machine',recheck:async()=>finished?'policy_changed':undefined};
 const broker=new BytedcliBroker({authority:async()=>({ok:true,authority}),executor:{execute:async r=>{finished=true;return {schema:BYTEDCLI_EXEC_SCHEMA,requestId:r.requestId,operationId:r.operation.id,effectiveIdentity:{kind:'machine',accountFingerprint:'sha256:actual-machine'},outcome:'completed',stdoutBase64:'cHJpdmF0ZQ==',stderrBase64:'',exitCode:0};},retireSession:async()=>{},close:async()=>{}}});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:broker});
 expect(await (await post({...body,argv:['codebase','mr','close','1','--repo','ns/repo']})).json()).toMatchObject({outcome:'write_outcome_unknown',effectiveIdentity:{kind:'machine',accountFingerprint:'sha256:actual-machine'},stdoutBase64:''});
});

it('serves the broker through an exact signed relay peer and refuses changed request bytes', async () => {
 const f=fixture({relay:true,machine:true});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
 const token=createProtectedLoopbackProxyAttestation('ab'.repeat(32),{sessionId:'s-broker',serviceId:'bytedcli-exec',workerGeneration:1,turnId:'turn-A',peer:{pid:321,procStart:'123456'},method:'POST',path:'/api/bytedcli-exec',headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify(body))});
 const headers={[PROTECTED_LOOPBACK_ATTESTATION_HEADER]:token};
 expect(await (await post(body,headers)).json()).toMatchObject({outcome:'completed',effectiveIdentity:{kind:'machine'}});
 expect(await (await post({...body,requestId:'changed'},headers)).json()).toMatchObject({errorCode:'execution_unverified'});
 expect(f.calls()).toBe(1);
});

it.each(['client','host'])('propagates %s closure through the protected relay to an in-flight broker write',async closeKind=>{
 const f=fixture({wait:true,relay:true,deadlineMs:5000});
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true,bytedcliBroker:f.broker});
 const root=mkdtempSync(join(tmpdir(),'broker-relay-cancel-'));
 const policy=normalizeProtectedHttpEgressPolicy({id:'fixture.cancel.v1',targets:[{scheme:'https',host:'fixture.example',port:443,denyRoutes:[{methods:['POST'],path:'/write'}]}]})!;
 const host=await startSessionProtectedHttpEgressHost({sessionId:'s-broker',dataDir:root,policy,policyDigest:protectedHttpEgressPolicyDigest(policy),frozenAddresses:[['192.0.2.10']],loopbackServices:bytedcliLoopbackServices(ipc.port).filter(service=>service.id==='bytedcli-exec'),loopbackProxyAttestation:{secret:'ab'.repeat(32),workerGeneration:1,sessionId:'s-broker',currentTurn:()=>({turnId:'turn-A'})}});
 const bridge=await startProtectedLocalServiceLoopbackBridge({socketPath:host.socketPath,serviceId:'bytedcli-exec',listenPort:0,method:'POST',path:'/api/bytedcli-exec',forwardHeaders:['content-type'],attestProcessPeer:true},async()=>({pid:321,procStart:'123456'}));
 try{
  const controller=new AbortController();
  const pending=loopbackFetchImpl(bridge.origin+'/api/bytedcli-exec',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...body,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','fixture']}),signal:controller.signal}).then(()=>true,()=>false);
  await f.entered;
  if(closeKind==='client')controller.abort();else await host.close();
  await pending;
  const until=Date.now()+500;
  while(!f.aborted()&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,5));
  expect(f.aborted()).toBe(true);
 }finally{await bridge.close();await host.close();rmSync(root,{recursive:true,force:true});}
});
