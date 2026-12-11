import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InternalTaskControl, parseInternalTaskCommand, type InternalTaskCaller, type InternalTaskSpec } from '../src/core/internal-task-control.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalAgentRegistry, type InternalAgentProfile } from '../src/services/internal-agent-registry.js';
import { InternalTaskOutbox } from '../src/services/internal-task-outbox.js';
import { InternalTaskTransport } from '../src/services/internal-task-transport.js';
import { cmdInternalTask } from '../src/cli/internal-task-command.js';
const dirs: string[] = [];
const profile: InternalAgentProfile = { appId: 'worker', name: 'analysis', hostId: 'here', enabled: true, domains: ['code'], responsibilities: 'code analysis', models: ['model'], tools: ['git'], skills: ['code'], taskTypes: ['analysis'], inputContract: 'text', outputContract: 'evidence', originalUserAuth: true };
const caller: InternalTaskCaller = { appId: 'main', sessionId: 'session', turnId: 'message', userOpenId: 'ou_person', chatId: 'oc_original', rootId: 'om_original', messageId: 'om_message' };
const spec: InternalTaskSpec = { taskId: 'a', dependencies: [], requirement: { domains: ['code'], tools: ['git'], skills: [], taskType: 'analysis', originalUserAuth: false }, instruction: 'analyze', input: { text: '请 @BotA 确认' }, acceptance: ['evidence'], operationKey: 'repo:file:analyze' };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-control-')); dirs.push(dir);
  const registry = new InternalAgentRegistry([profile, { ...profile, appId: 'remote', hostId: 'elsewhere' }], { hostId: 'here', isLocalApp: id => id === 'worker' });
  for(const agent of registry.list())registry.observe(agent.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime = new InternalTaskRuntimeStore(dir, 'main'), control = new InternalTaskControl(dir, 'main', registry, runtime);
  return { dir, runtime, registry, control };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); vi.restoreAllMocks(); });
describe('accepted internal task coordinator path', () => {
  it.each(['private-session', 'normal-group-session', 'topic-session'])('does not require owner/admin/taskRouting: %s', sessionId => {
    const { control } = fixture();
    const result = control.execute({ ...caller, sessionId }, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    expect(result.state.tasks.a.producerId).toBe('remote');
    expect(result.state.tasks.a.status).toBe('offered');
    expect(result.delivery).toBe('durable_outbox');
  });
  it('filters auth and professional compatibility before load or remote preference', () => {
    const { registry } = fixture();
    expect(registry.match({ ...spec.requirement, originalUserAuth: true }).eligible.map(a => a.appId)).toEqual(['worker']);
    expect(registry.match({ ...spec.requirement, tools: ['unknown'] }).eligible).toEqual([]);
    const forged = new InternalAgentRegistry([{ ...profile, appId: 'not-installed' }], { hostId: 'here', isLocalApp: () => false });
    expect(forged.list()[0].canReuseOriginalUser).toBe(false);
  });
  it('expires observed availability and rejects forged types', () => {
    let now = 100;
    const registry = new InternalAgentRegistry([profile], { hostId: 'here', isLocalApp: () => true, now: () => now });
    registry.observe('worker', { observedAt: 100, expiresAt: 120, online: true, running: 1, capacity: 1 });
    expect(registry.match(spec.requirement).eligible).toEqual([]);
    now = 121; expect(registry.list()[0].availability).toBe('unknown');
    expect(() => registry.observe('worker', { observedAt: 121, expiresAt: 140, online: ['true'], running: 0, capacity: 1 } as any)).toThrow();
  });
  it('binds parents to original caller/session and preserves stable operation across revision/task rename', () => {
    const { control } = fixture();
    const first = control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    expect(() => control.execute({ ...caller, userOpenId: 'ou_other' }, { action: 'status', parentTaskId: first.parentTaskId })).toThrow('owner_mismatch');
    expect(() => control.execute({ ...caller, sessionId: 'another' }, { action: 'status', parentTaskId: first.parentTaskId })).toThrow('owner_mismatch');
    const next = control.execute(caller, { action: 'plan', parentTaskId: first.parentTaskId, revision: 2, tasks: [{ ...spec, taskId: 'renamed' }] }) as any;
    expect(next.state.tasks.renamed.operationId).toBe(first.state.tasks.a.operationId);
    expect(next.state.reconciledOperations).toContain(first.state.tasks.a.operationId);
  });
  it('replays exact plans but rejects changed payload at the same revision and invalid DAG', () => {
    const { control } = fixture();
    const result = control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    expect((control.execute(caller, { action: 'plan', parentTaskId: result.parentTaskId, revision: 1, tasks: [spec] }) as any).replay).toBe(true);
    expect(() => control.execute(caller, { action: 'plan', parentTaskId: result.parentTaskId, revision: 1, tasks: [{ ...spec, input: 'different' }] })).toThrow('revision_conflict');
    expect(() => control.execute(caller, { action: 'plan', parentTaskId: result.parentTaskId, revision: 2, tasks: [{ ...spec, dependencies: ['missing'] }] })).toThrow('Missing dependency');
  });
  it('recovers a plan after control metadata committed and runtime write failed', () => {
    const { control, runtime, registry, dir } = fixture();
    const transition = vi.spyOn(runtime, 'transition').mockImplementationOnce(() => { throw new Error('disk'); });
    expect(() => control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] })).toThrow('disk');
    transition.mockRestore();
    const restored = new InternalTaskControl(dir, 'main', registry, new InternalTaskRuntimeStore(dir, 'main'));
    const result = restored.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    expect(result.replay).toBe(true); expect(result.state.tasks.a.status).toBe('offered');
  });
  it('rejects spoofed caller fields, non-JSON values and stringified auth flags', () => {
    for (const command of [
      { action: 'agents', userOpenId: 'owner' },
      { action: 'plan', revision: 1, tasks: [{ ...spec, input: Infinity }] },
      { action: 'plan', revision: 1, tasks: [{ ...spec, requirement: { ...spec.requirement, originalUserAuth: 'false' } }] },
    ]) expect(() => parseInternalTaskCommand(command)).toThrow();
  });
  it('CLI sends no asserted user or target destination and retains host failure', async () => {
    const fetch = vi.fn(async (_url, init) => {
      expect(JSON.parse(init!.body as string)).toEqual({ sessionId: 'session', command: { action: 'agents' } });
      return new Response(JSON.stringify({ ok: false, error: 'internal_caller_unverified' }), { status: 403 });
    });
    const out = vi.fn();
    expect(await cmdInternalTask(['agents', '--json'], { context: () => ({ sessionId: 'session', larkAppId: 'main', ipcPort: 1234 }), fetch: fetch as any, out })).toBe(2);
    expect(out).toHaveBeenCalledWith({ ok: false, error: 'internal_caller_unverified' });
  });
  it('drives durable real wire intents once and binds reports to the exact topic', async () => {
    const { control, runtime, dir } = fixture();
    const planned = control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    const writes: any[] = [];
    const transport = new InternalTaskTransport(dir, { appId: 'main', fixedChatId: 'oc_internal', peers: [{ appId: 'remote', openId: 'ou_remote' }] }, { write: async wire => { writes.push(wire); return writes.length === 1 ? 'om_root' : 'om_offer'; } });
    const outbox = new InternalTaskOutbox({ appId: 'main', control, runtime, transport,
      prepareOffer: async task => ({ spec: task!.spec }), wake: async () => { throw new Error('not parked'); } });
    await outbox.tick(); await outbox.tick();
    expect(writes).toHaveLength(2); expect(writes[1].rootId).toBe('om_root');
    expect(writes[1].content).toContain('ou_remote'); expect(writes[1].content).toContain('请 @BotA 确认');
    expect(runtime.executionFacts(planned.parentTaskId)[0].route).toEqual({ chatId: 'oc_internal', rootId: 'om_root' });
  });
  it('cancellation during async preparation cannot publish a stale offer', async () => {
    const { control, runtime, dir } = fixture();
    const result = control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as any;
    const write = vi.fn();
    const transport = new InternalTaskTransport(dir, { appId: 'main', fixedChatId: 'oc_internal', peers: [{ appId: 'remote', openId: 'ou_remote' }] }, { write });
    const outbox = new InternalTaskOutbox({ appId: 'main', control, runtime, transport, wake: vi.fn(),
      prepareOffer: async () => { control.execute(caller, { action: 'cancel', parentTaskId: result.parentTaskId, requestId: 'cancel' }); return {}; } });
    await outbox.tick(); expect(write).not.toHaveBeenCalled();
  });
});

it('retry requires exact failed no-effect attempt and replay cannot issue another attempt', () => {
 const { control, runtime } = fixture();
 const result = control.execute(caller,{action:'plan',revision:1,tasks:[spec]}) as any;
 const parentTaskId = result.parentTaskId;
 const command = {action:'retry',parentTaskId,taskId:spec.taskId,attempt:1,requestId:'retry-one'};
 expect(()=>control.execute(caller,command)).toThrow('verified_no_effect');
 runtime.transition({kind:'failed',parentTaskId,planRevision:1,eventId:'safe-failure',taskId:spec.taskId,attempt:1,
   result:{sideEffect:'none',evidence:['preflight rejected before side effects'],output:null}});
 const retry = control.execute(caller,command) as any;
 expect(retry.state.tasks[spec.taskId].attempt).toBe(2);
 expect((control.execute(caller,command) as any).replay).toBe(true);
 runtime.transition({kind:'failed',parentTaskId,planRevision:1,eventId:'unsafe-failure',taskId:spec.taskId,attempt:2,
   result:{sideEffect:'unknown',evidence:[],output:null}});
 expect(()=>control.execute(caller,{...command,attempt:2,requestId:'retry-two'})).toThrow('verified_no_effect');
});

it('cold parent resumes frozen original requirement and revision instructions, not only digests/results', async () => {
 const { readInternalTaskRecoveryContext } = await import('../src/core/internal-task-control.js');
 const {control,dir} = fixture();
 const created = control.execute({...caller, requestContext:'original requirement and attachments'}, {action:'plan',revision:1,tasks:[spec]}) as any;
 control.execute({...caller, requestContext:'change output format only'}, {action:'plan',parentTaskId:created.parentTaskId,revision:2,tasks:[spec]});
 expect(readInternalTaskRecoveryContext(dir,caller.appId,created.parentTaskId)).toEqual({originalRequest:'original requirement and attachments',
   plan:{revision:2,tasks:[spec]}, amendments:[{revision:2,requestContext:'change output format only'}]});
 expect(()=>readInternalTaskRecoveryContext(dir,'another',created.parentTaskId)).toThrow();
});

it.each(['reference','content-digest'] as const)('invalidates changed %s attachments and their downstream results without cancelling an independent running branch',change=>{
 const f=fixture(),first={messageId:'om_file',key:'file_old',type:'file' as const,name:'input.txt',sha256:'a'.repeat(64),size:3};
 const upstream={...spec,taskId:'a',attachments:[first]},downstream={...spec,taskId:'d',dependencies:['a'],operationKey:'downstream'},independent={...spec,taskId:'b',operationKey:'unrelated'};
 const initial=f.control.execute(caller,{action:'plan',revision:1,tasks:[upstream,downstream,independent]}) as any;
 const parent=initial.parentTaskId;
 const complete=(id:string,index:number)=>{
  const task=f.runtime.snapshot(parent)!.tasks[id];f.runtime.bindExecutionRoute(parent,id,task.executionRevision,task.attempt,{producerId:task.producerId,chatId:'internal',rootId:`root-${id}`});
  f.runtime.acceptReport({version:1,eventId:`result-${id}`,kind:'RESULT',sourceAppId:task.producerId,targetAppId:'main',parentTaskId:parent,taskId:id,planRevision:task.executionRevision,attempt:task.attempt,seq:3,executionChatId:'internal',executionRootId:`root-${id}`,payload:{outcome:'completed',sideEffect:'none',evidence:['read-only artifact verified'],output:`old-${id}`}},String(index).repeat(64));
 };
 complete('a',1);complete('d',2);
 const before=f.runtime.snapshot(parent)!,second=change==='reference'?{...first,messageId:'om_new',key:'file_new'}:{...first,sha256:'b'.repeat(64)};
 f.control.execute(caller,{action:'plan',parentTaskId:parent,revision:2,tasks:[{...upstream,attachments:[second]},downstream,independent]});
 const after=f.runtime.snapshot(parent)!;
 expect(after.tasks.a.inputDigest).not.toBe(before.tasks.a.inputDigest);expect(after.tasks.a.status).toBe('offered');expect(after.tasks.a.result).toBeUndefined();
 expect(after.tasks.d.status).toBe('pending');expect(after.tasks.d.result).toBeUndefined();expect(after.tasks.b).toEqual(before.tasks.b);
});
it('rejects an empty plan before creating a durable wait or dispatch',()=>{
 const f=fixture();expect(()=>f.control.execute(caller,{action:'plan',revision:1,tasks:[]})).toThrow('invalid_internal_command');expect(f.runtime.listReadyParents()).toEqual([]);
});

describe('host presence and original-identity admission',()=>{
 it('does not dispatch unknown, expired, offline, or busy agents',()=>{
  let now=100;const r=new InternalAgentRegistry([profile],{hostId:'here',isLocalApp:()=>true,now:()=>now});
  expect(r.match(spec.requirement).excluded).toEqual([{appId:'worker',reasons:['unknown']}]);
  r.observe('worker',{observedAt:100,expiresAt:110,online:true,running:0,capacity:1});expect(r.match(spec.requirement).eligible).toHaveLength(1);
  now=111;expect(r.match(spec.requirement).eligible).toEqual([]);
  r.observe('worker',{observedAt:111,expiresAt:120,online:false,running:0,capacity:1});expect(r.match(spec.requirement).eligible).toEqual([]);
  now=112;r.observe('worker',{observedAt:112,expiresAt:120,online:true,running:1,capacity:1});expect(r.match(spec.requirement).eligible).toEqual([]);
 });
 it('excludes local agents without original-user reuse even for non-privileged work',()=>{
  const r=new InternalAgentRegistry([{...profile,originalUserAuth:false}],{hostId:'here',isLocalApp:()=>true});
  r.observe('worker',{observedAt:Date.now(),expiresAt:Date.now()+10000,online:true,running:0,capacity:1});
  expect(r.match(spec.requirement)).toMatchObject({eligible:[],excluded:[{reasons:['local_original_user_auth_required']}]});
 });
 it('freezes original-local vs independent-remote in the accepted contract, independent of task private-auth requirement',()=>{
  const f=fixture();const local=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec,agentAppId:'worker'}]}) as any;
  expect(f.control.task(local.parentTaskId,1,'a')?.contract.identityMode).toBe('original_local');
  const remote=f.control.execute({...caller,turnId:'other'}, {action:'plan',revision:1,tasks:[{...spec,agentAppId:'remote'}]}) as any;
  expect(f.control.task(remote.parentTaskId,1,'a')?.contract.identityMode).toBe('independent_remote');
 });
});
it('actual same-key byte edits change the committed effective input and survive recovery',async()=>{
 const {fingerprintInternalPlanAttachments}=await import('../src/services/internal-task-plan-input.js');
 const {writeFileSync}=await import('node:fs');const f=fixture();let bytes='version-one';
 const references=[{messageId:'source-file',key:'same-key',name:'input.txt',type:'file' as const}];
 const provider={detail:async()=>({items:[{message_id:'source-file',chat_id:caller.chatId,root_id:caller.rootId,deleted:false}]}),download:async(_a:string,_m:string,_k:string,_t:'file'|'image',path:string)=>{writeFileSync(path,bytes);}};
 const fingerprint=()=>fingerprintInternalPlanAttachments({appId:caller.appId,origin:{...caller,replyMode:'thread'},references,stagingDir:join(f.dir,'inputs')},provider);
 const original=await fingerprint(),first=f.control.execute(caller,{action:'plan',revision:1,tasks:[{...spec,attachments:original}]}) as any;
 bytes='version-two';const changed=await fingerprint();
 f.control.execute(caller,{action:'plan',parentTaskId:first.parentTaskId,revision:2,tasks:[{...spec,input:{text:'updated request'},attachments:changed}]});
 const persisted=f.control.task(first.parentTaskId,2,spec.taskId)!;
 expect(persisted.spec).toMatchObject({input:{text:'updated request'},attachments:changed});
 expect(persisted.contract.inputDigest).not.toBe(first.state.tasks.a.inputDigest);
 const {readInternalTaskRecoveryContext}=await import('../src/core/internal-task-control.js');
 expect(readInternalTaskRecoveryContext(f.dir,caller.appId,first.parentTaskId).plan.tasks[0].attachments).toEqual(changed);
 expect(original[0].sha256).not.toBe(changed[0].sha256);
});
