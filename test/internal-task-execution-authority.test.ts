import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InternalTaskControl } from '../src/core/internal-task-control.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalAgentRegistry } from '../src/services/internal-agent-registry.js';
import { InternalTaskExecutionAuthority, type InternalAuthoritySession } from '../src/services/internal-task-execution-authority.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
function fixture(remote = false) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-execution-authority-')); dirs.push(dir);
  const registry = new InternalAgentRegistry([{ appId:'worker', name:'worker', hostId:'host', enabled:true, domains:['code'], responsibilities:'code',
    models:['model'], tools:['git'], skills:[], taskTypes:['code'], inputContract:'text', outputContract:'text', originalUserAuth:true }],
    { hostId:'host', isLocalApp:()=>true });
  for(const agent of registry.list())registry.observe(agent.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime = new InternalTaskRuntimeStore(dir,'main'), control = new InternalTaskControl(dir,'main',registry,runtime);
  const caller = { appId:'main', sessionId:'source', turnId:'om_user', userOpenId:'ou_original', userUnionId:'on_original', verifiedEmail:'original@example.test', chatId:'oc_original', rootId:'om_root', messageId:'om_user', replyMode:'thread' as const };
  const result = control.execute(caller,{ action:'plan', revision:1, tasks:[{ taskId:'task', dependencies:[],
    requirement:{ domains:['code'],tools:['git'],skills:[],taskType:'code',originalUserAuth:true }, instruction:'code',input:{},acceptance:['done'],operationKey:'repo:write' }] }) as {parentTaskId:string};
  runtime.bindExecutionRoute(result.parentTaskId,'task',1,1,{producerId:'worker',chatId:'oc_internal',rootId:'om_internal'});
  const offer: InternalTaskEnvelope = {version:1,eventId:'offer',kind:'OFFER',sourceAppId:'main',targetAppId:'worker',parentTaskId:result.parentTaskId,taskId:'task',planRevision:1,attempt:1,seq:1,executionChatId:'oc_internal',executionRootId:'om_internal',payload:{identityMode:remote?'independent_remote':'original_local'}};
  const session: InternalAuthoritySession = {sessionId:'worker-session',larkAppId:'worker',chatId:'oc_internal',rootMessageId:'om_internal',
    internalTask:{sourceAppId:'main',parentTaskId:result.parentTaskId,taskId:'task',planRevision:1,attempt:1,eventId:'offer',phase:'submitted'}};
  const executor = {appId:'worker',sessionId:session.sessionId,turnId:'trg_internal',workerGeneration:1};
  let cancelled=false, unavailable=false, disappeared=false, now=1000;
  const options = {dataDir:dir,secret:'secret',hostId:'host',appId:'worker',session:()=>session,offer:()=>offer,cancelled:()=>cancelled,now:()=>now,
    source:()=>{if(unavailable) throw new Error('local unavailable');return remote||disappeared?undefined:{hostId:'host',control,runtime};}};
  const service = new InternalTaskExecutionAuthority(options);
  const prepared = service.prepare(session,executor.turnId);
  Object.assign(session.internalTask!,{authorityMode:prepared.mode,authorityBindingId:prepared.bindingId});
  return {dir,service,options,session,offer,executor,runtime,control,caller,setDisappeared:()=>disappeared=true,parent:result.parentTaskId,setCancelled:()=>cancelled=true,setUnavailable:()=>unavailable=true,expire:()=>now+=400_000};
}
describe('production original identity authority composition',()=>{
  it('gets original identity from source control, not worker owner, and rebuilds after restart',()=>{
    const f=fixture();
    expect(f.service.resolve(f.executor)).toMatchObject({status:'verified',origin:{appId:'main',userOpenId:'ou_original',sessionId:'source',turnId:'om_user',rootMessageId:'om_root'}});
    expect(new InternalTaskExecutionAuthority(f.options).resolve({...f.executor,workerGeneration:2})).toMatchObject({status:'verified',executor:{workerGeneration:2}});
    f.expire(); expect(f.service.resolve(f.executor)).toMatchObject({status:'verified'});
  });
  it.each(['source-cancel','inbox-cancel','source-unavailable','missing-marker-proof','wrong-route','wrong-attempt'] as const)('denies without identity fallback: %s',kind=>{
    const f=fixture(); expect(f.service.resolve(f.executor)?.status).toBe('verified');
    if(kind==='source-cancel') f.control.execute(f.caller,{action:'cancel',parentTaskId:f.parent,requestId:'cancel'});
    if(kind==='inbox-cancel') f.setCancelled();
    if(kind==='source-unavailable') f.setUnavailable();
    if(kind==='missing-marker-proof') delete f.session.internalTask!.authorityBindingId;
    if(kind==='wrong-route') f.session.rootMessageId='other';
    if(kind==='wrong-attempt') f.session.internalTask!.attempt=2;
    expect(f.service.resolve(f.executor)?.status).toBe('blocked');
  });
  it('remote execution never projects original identity, even though source text mentions a human',()=>{
    const f=fixture(true); const proof=f.service.resolve(f.executor);
    expect(proof).toMatchObject({status:'independent_remote'});expect(proof).not.toHaveProperty('origin');
    f.session.internalTask!.authorityMode='original-user';expect(f.service.resolve(f.executor)?.status).toBe('blocked');
  });
  it('missing persisted marker cannot erase the trusted inbox internal classification',()=>{
    const f=fixture();delete f.session.internalTask;
    expect(f.service.resolve(f.executor)?.status).toBe('blocked');
    expect(new InternalTaskExecutionAuthority(f.options).resolve({...f.executor,workerGeneration:2})?.status).toBe('blocked');
    Object.assign(f.session,{internalTask:undefined});expect(f.service.resolve(f.executor)?.status).toBe('blocked');
  });
  it('only a positively ordinary session without marker AND inbox mapping retains ordinary identity policy',()=>{
    const f=fixture();delete f.session.internalTask;
    const ordinary=new InternalTaskExecutionAuthority({...f.options,offer:()=>undefined});
    expect(ordinary.resolve(f.executor)).toBeUndefined();
  });
  it('preserves app-independent identity hints from the verified original origin',()=>{
    const f=fixture();expect(f.service.resolve(f.executor)).toMatchObject({status:'verified',origin:{userUnionId:'on_original',verifiedEmail:'original@example.test'}});
  });
  it('local source disappearing cannot become remote independent, before or after restart/expiry',()=>{
    const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
    f.setDisappeared();
    expect(()=>f.service.prepare(f.session,f.executor.turnId)).toThrow(/source_disappeared/);
    expect(f.service.resolve(f.executor)?.status).toBe('blocked');
    f.expire();expect(new InternalTaskExecutionAuthority(f.options).resolve({...f.executor,workerGeneration:2})?.status).toBe('blocked');
  });
  it.each(['inbox','source'] as const)('cancel preceding first authority prepare never issues a grant: %s',kind=>{
    const f=fixture();delete f.session.internalTask!.authorityMode;delete f.session.internalTask!.authorityBindingId;
    if(kind==='inbox')f.setCancelled();else f.control.execute(f.caller,{action:'cancel',parentTaskId:f.parent,requestId:'before-start'});
    const restarted=new InternalTaskExecutionAuthority(f.options);
    expect(()=>restarted.prepare(f.session,f.executor.turnId)).toThrow();
    expect(restarted.resolve(f.executor)?.status).toBe('blocked');
    expect(readdirSync(join(f.dir,'internal-task-authority-v1')).filter(n=>n.endsWith('.json'))).toEqual([]);
  });
  it('damaged persisted grant cannot be silently replaced within its lease or fall back to owner',()=>{
    const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
    const directory=join(f.dir,'internal-task-authority-v1'), name=readdirSync(directory).find(n=>n.endsWith('.json'))!;
    const path=join(directory,name), row=JSON.parse(readFileSync(path,'utf8'));
    row.payload.binding.origin.userOpenId='ou_owner';writeFileSync(path,JSON.stringify(row));
    expect(f.service.resolve(f.executor)).toMatchObject({status:'blocked',reason:'invalid_signature'});
    expect(readdirSync(directory).filter(n=>n.endsWith('.json'))).toEqual([name]);
    f.setUnavailable();f.expire();
    expect(new InternalTaskExecutionAuthority(f.options).resolve(f.executor)?.status).toBe('blocked');
  });
  it('unavailable source after a lease expires cannot be reminted from cached original identity',()=>{
    const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
    f.setUnavailable();f.expire();expect(f.service.resolve(f.executor)?.status).toBe('blocked');
  });
  it('a cancellation restored before a stale executor resolves defeats its formerly valid signed grant',()=>{
    const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
    f.control.execute(f.caller,{action:'cancel',parentTaskId:f.parent,requestId:'cancel-after-start'});
    expect(f.service.resolve(f.executor)?.status).toBe('blocked');
    expect(new InternalTaskExecutionAuthority(f.options).resolve({...f.executor,workerGeneration:2})?.status).toBe('blocked');
  });

  it.each(['internal-task-control-v1','internal-task-runtime-v1'] as const)('corrupt durable source %s remains blocked across restart instead of treating it as remote',category=>{
    const f=fixture();expect(f.service.resolve(f.executor)?.status).toBe('verified');
    const base=join(f.dir,category), appDirectory=join(base,readdirSync(base)[0]);
    const path=join(appDirectory,readdirSync(appDirectory).find(n=>n.endsWith('.json'))!);
    writeFileSync(path,'{');
    const restarted=new InternalTaskExecutionAuthority(f.options);
    expect(()=>restarted.prepare(f.session,f.executor.turnId)).toThrow();
    expect(restarted.resolve({...f.executor,workerGeneration:2})?.status).toBe('blocked');
    expect(readFileSync(path,'utf8')).toBe('{');
  });

});

it('wire identity mode cannot downgrade a local user or promote a remote original actor',()=>{
 const local=fixture();local.offer.payload.identityMode='independent_remote';expect(local.service.resolve(local.executor)?.status).toBe('blocked');
 const remote=fixture(true);remote.offer.payload.identityMode='original_local';expect(remote.service.resolve(remote.executor)?.status).toBe('blocked');
});
