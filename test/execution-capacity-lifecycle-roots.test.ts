import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
let restoreFixtureHome: (() => void) | undefined;
function ownedFixtureHome(home: string): () => void {
 if (!isInsideDir(home, process.env.__TEST_DATA_DIR_FENCE)) throw new Error('lifecycle fixture HOME is outside its owned test fence');
 mkdirSync(home, { recursive: true });
 const before: NodeJS.ProcessEnv = { ...process.env };
 const after: NodeJS.ProcessEnv = { ...before, HOME: home, USERPROFILE: home };
 fenceHomeRootedEnv(home, after);
 const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]);
 for (const key of changed) { if (after[key] === undefined) delete process.env[key]; else process.env[key] = after[key]; }
 return () => { for (const key of changed) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } };
}
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { botmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import { runWorkflow as runFacadeWorkflow } from '../src/workflows/v3/runtime.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { probeV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { appendEventDurable, readJournal } from '../src/workflows/v3/journal.js';
import { findOnlineDaemon } from '../src/utils/daemon-discovery.js';
import { spawnTsScript } from './helpers/ts-runner.js';
const SOURCE='lifecycle_source', RECEIVER='lifecycle_receiver', SECRET='synthetic-lifecycle-local-secret';
const OUT=process.env.LIFECYCLE_OUT ?? mkdtempSync(join(tmpdir(), 'capacity-lifecycle-evidence-'));
let receiver: ChildProcess, daemon: any, nativeTrace: string, wireTrace: string, errors: string;
const children: ChildProcess[]=[];
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const hash=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex');
const lines=(path:string)=>existsSync(path)?readFileSync(path,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
function save(name:string, value:any) { writeFileSync(join(OUT,`${name}.json`),JSON.stringify({at:new Date().toISOString(),dataDir,...value},null,2)); }
function command(name:string) { return new Promise<any>((resolve,reject)=> { const timer=setTimeout(()=>{receiver.off('message',listener);reject(new Error(`receiver ${name}: ${errors}`));},name==='ready'?15000:5000); const listener=(event:any)=>{if(event.command!==name)return;clearTimeout(timer);receiver.off('message',listener);event.error?reject(new Error(event.error)):resolve(event.value);};receiver.on('message',listener);receiver.send({command:name}); }); }
async function state() { return (await command('snapshot')).state; }
async function until(predicate:()=>boolean|Promise<boolean>, timeout=6000) { const start=Date.now();while(!await predicate()){if(Date.now()-start>timeout)throw new Error(`private condition timeout ${errors}`);await sleep(20);} }
function authorize(runId:string, loop=false) {
 const dag=validateDag(loop?{runId,nodes:[{id:'prior',type:'goal',goal:'private preliminary output'},{id:'fix',type:'loop',bot:RECEIVER,depends:['prior'],maxIterations:1,body:{nodes:[{id:'verify',type:'goal',goal:'unknown original loop work',resultSchema:{type:'object',properties:{done:{type:'boolean'}},required:['done']}}]},exit:{node:'verify',when:{path:'result.done',equals:true}},feedback:[],output:{from:'verify'}}]}:{runId,nodes:[{id:'work',type:'goal',goal:'unknown original work'}]});
 const snapshots=loop?{'':{larkAppId:SOURCE,cliId:'claude-code',workingDir:dataDir},[RECEIVER]:{larkAppId:RECEIVER,cliId:'claude-code',workingDir:dataDir}}:{'':{larkAppId:RECEIVER,cliId:'claude-code',workingDir:dataDir}};
 const runDir=join(dataDir,'runs',runId);mkdirSync(runDir,{recursive:true});writeFileSync(join(runDir,'dag.json'),JSON.stringify(dag));writeFileSync(join(runDir,'bots.snapshot.json'),JSON.stringify(serializeFrozenBotSnapshots(new Map(Object.entries(snapshots)) as any)));
 publishRunEnvelopeOnce(runDir,makeManualCliRunEnvelope({runId,createdAt:new Date().toISOString(),authorizedAt:new Date().toISOString(),chatBinding:{larkAppId:SOURCE,chatId:'private-origin'},artifacts:{dag:artifactRef(runDir,'dag.json'),botSnapshots:artifactRef(runDir,'bots.snapshot.json')}}));
 return {dag,snapshots,runDir};
}
function nativePool(capacity:any, hold=false) {
 return createEphemeralPool({executionCapacity:capacity,resolveLarkAppSecret:()=>'private-external-worker-secret',workerPath:process.cwd(),quiesceMs:1,manifestPollMs:10,manifestSettleMs:1,factory:{spawn(opts){ const child=spawnTsScript(join(process.cwd(),'test/lifecycle-fake-worker.ts'),[],{cwd:process.cwd(),env:{...opts.env,PROBE_NATIVE_TRACE_PATH:nativeTrace,...(hold?{PROBE_CRASH_ON_ATTEMPT:'work#001'}:{})},stdio:['ignore','pipe','pipe','ipc']});children.push(child);child.stdout?.on('data',()=>{});child.stderr?.on('data',chunk=>{errors+=chunk.toString();});return {send:(message: unknown)=>child.send(message as never),on:(event:any,callback:any)=>child.on(event,callback),kill:(signal?: NodeJS.Signals)=>child.kill(signal),get pid(){return child.pid;},stdout:child.stdout,stderr:child.stderr} as any;}}});
}
const validate=async(path:string,dir:string)=>{try{return {ok:true,manifest:await readAndValidateManifest(path,dir)}}catch(error){return {ok:false,problems:[String(error)]}}};
function options(record:any){return {baseDir:join(dataDir,'runs'),authorizedArtifacts:true,frozenBotSnapshots:new Map(Object.entries(record.snapshots)) as any,chatBinding:{larkAppId:SOURCE,chatId:'private-origin'},perBotConcurrency:2,perCliConcurrency:2};}
async function settle(capacity:any,binding:any,journal:string){let finalized=0;capacity.recoverClosed(binding,hash(journal),()=>{finalized++;});await until(async()=>!Object.values((await state())?.records??{}).some((row:any)=>row.subject?.attemptId===binding.attemptId&&row.token));return finalized;}
async function runtimeChild(record:any, extra:any){const spec={...record,source:SOURCE,receiver:RECEIVER,secret:SECRET,daemon,baseDir:join(dataDir,'runs'),nativeTrace,faultTrace:join(dataDir,'fault.ndjson'),...extra};const path=join(dataDir,`runtime-${Date.now()}.json`);writeFileSync(path,JSON.stringify(spec));const child=spawnTsScript(join(process.cwd(),'test/lifecycle-runtime-child.ts'),[path],{cwd:process.cwd(),env:{...process.env,SESSION_DATA_DIR:dataDir},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout?.on('data',chunk=>{stdout+=chunk.toString();});child.stderr?.on('data',chunk=>{stderr+=chunk.toString();});return await new Promise<any>(resolve=>child.on('close',(code,signal)=>resolve({code,signal,stdout,stderr,specPath:path,pid:child.pid})));}
beforeEach(async()=>{
 dataDir=mkdtempSync(join(process.env.__TEST_DATA_DIR_FENCE!, 'lifecycle-native-'));nativeTrace=join(dataDir,'native.ndjson');wireTrace=join(dataDir,'wire.ndjson');errors='';
 restoreFixtureHome = ownedFixtureHome(join(dataDir, 'home'));
 registerBot({larkAppId:SOURCE,larkAppSecret:'',apiOnly:true,cliId:'claude-code',executionConcurrency:{enabled:false}});registerBot({larkAppId:RECEIVER,larkAppSecret:'',apiOnly:true,cliId:'claude-code',executionConcurrency:{enabled:true,totalPerBot:1,defaultPerInitiator:10}});store.init(SOURCE);
 mkdirSync(join(homedir(),'.botmux'),{recursive:true});writeFileSync(join(homedir(),'.botmux','.dashboard-secret'),SECRET,{mode:0o600});
 receiver=spawnTsScript(join(process.cwd(),'test/lifecycle-receiver.ts'),[],{cwd:process.cwd(),env:{...process.env,SESSION_DATA_DIR:dataDir,PROBE_RECEIVER:RECEIVER,PROBE_SECRET:SECRET,PROBE_BASE_DIR:join(dataDir,'runs'),PROBE_WIRE_TRACE_PATH:wireTrace},stdio:['ignore','pipe','pipe','ipc']});receiver.stdout?.on('data',()=>{});receiver.stderr?.on('data',chunk=>{errors+=chunk.toString();});daemon=await command('ready');
});
afterEach(async()=>{
 try {
  for(const child of children.splice(0)){if(child.exitCode===null&&child.connected){child.send({type:'close'});await new Promise(resolve=>child.once('close',resolve));}}
  if(receiver&&receiver.exitCode===null){const exit=new Promise(resolve=>receiver.once('close',resolve));await command('finish');await exit;}
 } finally {
  restoreFixtureHome?.(); restoreFixtureHome = undefined;
  if (dataDir && isInsideDir(join(dataDir, 'home'), process.env.__TEST_DATA_DIR_FENCE)) rmSync(join(dataDir, 'home'), { recursive: true, force: true });
  vi.useRealTimers();
 }
});
describe('capacity lifecycle root regressions',()=>{
 it('isolates lifecycle credential fixture HOME beneath its owned data directory', async()=>{
  expect(homedir(), 'the lifecycle fixture must not write the surrounding test HOME').toBe(join(dataDir, 'home'));
  expect(hash(join(homedir(), '.botmux', '.dashboard-secret'))).toBe(createHash('sha256').update(SECRET).digest('hex'));
  expect(daemon.larkAppId).toBe(RECEIVER);
 });
 it('restores lifecycle HOME overrides after a failing nested fixture and keeps its surrounding secret intact', () => {
  const outerHome = homedir(), before = { ...process.env };
  const outerSecret = join(outerHome, '.botmux', '.dashboard-secret'), beforeHash = hash(outerSecret), beforeMode = statSync(outerSecret).mode;
  const nested = join(dataDir, 'nested-home');
  let restore: (() => void) | undefined;
  try {
   restore = ownedFixtureHome(nested);
   mkdirSync(join(nested, '.botmux'), { recursive: true });
   writeFileSync(join(nested, '.botmux', '.dashboard-secret'), 'nested-owned-fixture-only', { mode: 0o600 });
   expect(homedir()).toBe(nested);
   throw new Error('owned fixture setup failure');
  } catch (error) {
   expect(String(error)).toContain('owned fixture setup failure');
  } finally { restore?.(); }
  expect({ ...process.env }).toEqual(before);
  expect(homedir()).toBe(outerHome);
  expect(hash(outerSecret)).toBe(beforeHash);
  expect(statSync(outerSecret).mode).toBe(beforeMode);
  rmSync(nested, { recursive: true, force: true });
 });
 it('rejects an unfenced lifecycle HOME before creating or writing it', () => {
  const unsafe = join(process.env.__TEST_DATA_DIR_FENCE!, '..', 'outside-fixture-home');
  const before = { ...process.env };
  expect(() => ownedFixtureHome(unsafe)).toThrow('lifecycle fixture HOME is outside its owned test fence');
  expect(existsSync(unsafe)).toBe(false);
  expect({ ...process.env }).toEqual(before);
 });
 it('S3 facade routes inherited loop through managed reservation and durable settlement',async()=>{
  const record=authorize('facade-unmanaged-loop',true);const pool=nativePool(undefined);const outcome=await runFacadeWorkflow(record.dag,{runNode:pool.runNode,resolveBotSnapshot:selector=>(record.snapshots as Record<string, any>)[selector??''],attemptLeaseProvider:createBotmuxAttemptLeaseProvider(),validateManifest:validate},options(record));await until(async()=>!Object.values((await state())?.records??{}).some((row:any)=>row.token));/* negative-only window spanning two ~250ms poll beats: the clean snapshot must be re-taken after any late reservation lands */await sleep(500);const before=await state();expect((Object.values(before.records) as any[]).filter(row=>row.token),'a late reservation after the first clean instant must still be observed before manual settle').toHaveLength(0);const journal=join(record.runDir,'journal.ndjson'),attemptId='fix.i001.verify/attempts/001',binding={runId:record.dag.runId,attemptId,attemptDir:join(record.runDir,attemptId)};const native=lines(nativeTrace),wire=lines(wireTrace);const finalized=await settle(createRemoteExecutionCapacityPort({daemon,secret:SECRET}),binding,journal);save('S3-production-facade-unmanaged-loop',{outcome,before,afterValidProof:await state(),native,wire,finalized,journal:readJournal(journal),sourceOwned:store.executionCapacityOwnedBotId()});expect(outcome).toMatchObject({reason:'terminal',runStatus:'succeeded'});expect(native.filter(event=>event.type==='native_input'&&event.attemptId.startsWith('fix.i001.verify'))).toHaveLength(1);expect((Object.values(before.records) as any[]).filter(row=>row.token),'explicit unstarted producer error must not permanently strand quota').toHaveLength(0);
 });
 it('S3 CONTROL: shared runtime and real production pool settle with a journal SHA only after physical close',async()=>{
  const record=authorize('managed-pool');const capacity=createRemoteExecutionCapacityPort({daemon,secret:SECRET});const pool=nativePool(capacity);const outcome=await runWorkflow(record.dag,{runNode:pool.runNode,resolveBotSnapshot:()=>record.snapshots[''] as any,attemptLeaseProvider:createBotmuxAttemptLeaseProvider(),executionCapacity:capacity,validateManifest:validate},options(record));await until(async()=>!Object.values((await state())?.records??{}).some((row:any)=>row.token));save('S3-managed-control',{outcome,state:await state(),native:lines(nativeTrace),wire:lines(wireTrace),journal:readJournal(join(record.runDir,'journal.ndjson'))});expect(outcome).toMatchObject({reason:'terminal',runStatus:'succeeded'});expect(lines(nativeTrace).filter(event=>event.type==='native_input')).toHaveLength(1);expect(store.executionCapacityOwnedBotId()).toBe(SOURCE);
 });
 it('S2 inherited enabled orphan preserves UNKNOWN without native replay',async()=>{
  const record=authorize('loop-orphan-clean',true),attemptId='fix.i001.verify/attempts/001';const launch=await runtimeChild(record,{launch:true,crashMatch:'fix.i001.verify',attemptId});expect(launch.code,launch.stdout+launch.stderr).toBe(78);await sleep(100);const retry=await runtimeChild(record,{attemptId});await sleep(300);const journal=readJournal(join(record.runDir,'journal.ndjson'));save('S2-loop-shipping-without-hook',{launch,retry,state:await state(),journal,native:lines(nativeTrace),wire:lines(wireTrace),goalSHA256:[hash(join(record.runDir,'fix.i001.verify/attempts/001/goal.txt')),existsSync(join(record.runDir,'fix.i001.verify/attempts/002/goal.txt')) ? hash(join(record.runDir,'fix.i001.verify/attempts/002/goal.txt')) : null],sourceHookInstalled:false});expect(journal.some(event=>event.type==='nodeAttemptDrained')).toBe(false);expect(journal).toContainEqual(expect.objectContaining({type:'nodeBlocked',attemptId,errorCode:'EXECUTION_CAPACITY_OUTCOME_UNKNOWN'}));expect(lines(nativeTrace).filter(event=>event.type==='native_input'&&event.attemptId.startsWith('fix.i001.verify')),'old UNKNOWN input may not receive an automatic new-attempt native delivery').toHaveLength(1);
 });
 it('S4: actual installed cache must refresh receiver boot for reconciliation without authorizing stale native dispatch',async()=>{
  const record=authorize('cached-turnover');const cached=botmuxExecutionCapacityPort(RECEIVER)!;await cached.validateReceiver!(RECEIVER);const pool=nativePool(cached,true);const cancel=new AbortController();const running=runWorkflow(record.dag,{runNode:pool.runNode,resolveBotSnapshot:()=>record.snapshots[''] as any,attemptLeaseProvider:createBotmuxAttemptLeaseProvider(),executionCapacity:cached,validateManifest:validate},{...options(record),cancelSignal:cancel.signal});await until(()=>lines(nativeTrace).some(event=>event.type==='native_input'));
  const occupied=await state(),row=(Object.values(occupied.records) as any[])[0];const grant={receiverBot:RECEIVER,subjectId:row.sessionId,requestId:row.inFlight[0].id,token:row.token,ownerEpoch:row.ownerEpoch};const oldDaemon=daemon;daemon=await command('turnover');let staleError='';try{await cached.beforeDispatch(grant,'input');}catch(error){staleError=String(error);}
  cancel.abort('private cancellation after fake peer boot turnover');const outcome=await running;const journal=join(record.runDir,'journal.ndjson'),binding={runId:record.dag.runId,attemptId:'work#001/attempts/001',attemptDir:join(record.runDir,'work#001/attempts/001')};const again=botmuxExecutionCapacityPort(RECEIVER)!;const discovered=findOnlineDaemon(RECEIVER,dataDir);let freshValidationError='';try{await again.validateReceiver!(RECEIVER);}catch(error){freshValidationError=String(error);}
  let autoFinalized=0;again.recoverClosed!(binding,hash(journal),()=>autoFinalized++);await until(()=>autoFinalized>=1);/* negative-only window spanning two ~250ms poll beats: a late duplicate finalize must still be observed before the exactly-once assertion */await sleep(500);expect(autoFinalized,'automatic recovery finalizes exactly once').toBe(1);const afterAutomatic=await state();const manual=createRemoteExecutionCapacityPort({daemon,secret:SECRET});await manual.validateReceiver!(RECEIVER);const finalized=await settle(manual,binding,journal);save('S4-cached-boot-turnover',{oldDaemon,daemon,discovered,sameCachedObject:again===cached,staleError,freshValidationError,outcome,occupied,afterAutomatic,autoFinalized,manualFreshControl:await state(),finalized,native:lines(nativeTrace),wire:lines(wireTrace),journal:readJournal(journal),sourceOwned:store.executionCapacityOwnedBotId()});expect(staleError).toMatch(/authentication|confirmed/);expect(lines(nativeTrace).filter(event=>event.type==='native_input')).toHaveLength(1);expect(freshValidationError,'automatic discovery must select a fresh boot-bound adapter, never blind auth bypass').toBe('');expect(autoFinalized).toBe(1);
 });

 for (const released of [false, true]) it(`S2 past charged drained prefix remains quarantined with policy off; released=${released}`, async()=>{
  const record=authorize(`past-prefix-${released}`,true), attemptId='fix.i001.verify/attempts/001';
  const binding={runId:record.dag.runId,attemptId,attemptDir:join(record.runDir,attemptId)},journal=join(record.runDir,'journal.ndjson');
  const launch=await runtimeChild(record,{launch:true,crashMatch:'fix.i001.verify',attemptId});
  expect(launch.code,launch.stdout+launch.stderr).toBe(78);
  await until(()=>probeV3AttemptWorkerFence(binding.attemptDir,binding).status==='dead');
  // Exact durable prefix emitted by b224 (verified in the retained native RED).
  appendEventDurable(journal,{type:'nodeAttemptDrained',nodeId:'fix.i001.verify',attemptId,reason:'orphanRecovery'});
  const before=await state();expect((Object.values(before.records) as any[]).some(row=>row.token)).toBe(true);
  if(released) await settle(createRemoteExecutionCapacityPort({daemon,secret:SECRET}),binding,journal);
  const afterRelease=await state();
  if(released) expect((Object.values(afterRelease.records) as any[]).some(row=>row.history?.length&&!row.token)).toBe(true);
  const retry=await runtimeChild(record,{attemptId,policyOff:true});
  save(`S2-past-prefix-${released}`,{launch,retry,before,afterRelease,state:await state(),journal:readJournal(journal),native:lines(nativeTrace),wire:lines(wireTrace)});
  expect(retry.stdout,retry.stderr).toContain('"runStatus":"blocked"');
  expect((Object.values((await state()).records) as any[]).filter(row=>row.token)).toHaveLength(0);
  expect(readJournal(journal)).toContainEqual(expect.objectContaining({type:'nodeBlocked',attemptId,errorCode:'EXECUTION_CAPACITY_OUTCOME_UNKNOWN'}));
  expect(lines(nativeTrace).filter(event=>event.type==='native_input'&&event.attemptId.startsWith('fix.i001.verify'))).toHaveLength(1);
 });

 it('S3 direct ephemeral pool without durable owner rejects before reservation or native input', async()=>{
  const record=authorize('direct-owner-required');const capacity=createRemoteExecutionCapacityPort({daemon,secret:SECRET});const pool=nativePool(capacity);
  const attemptId='work#001/attempts/001',attemptDir=join(record.runDir,attemptId);mkdirSync(join(attemptDir,'work'),{recursive:true});
  const env={BOTMUX_GOAL_PATH:join(attemptDir,'goal.txt'),BOTMUX_GOAL_INPUTS_PATH:join(attemptDir,'inputs.json'),BOTMUX_GOAL_OUTPUT_DIR:join(attemptDir,'work'),BOTMUX_GOAL_MANIFEST_PATH:join(attemptDir,'manifest.json'),BOTMUX_GOAL_ATTEMPT_DIR:attemptDir,BOTMUX_GOAL_V3:'1'};
  writeFileSync(env.BOTMUX_GOAL_PATH,'unknown original work');writeFileSync(env.BOTMUX_GOAL_INPUTS_PATH,JSON.stringify({inputs:[]}));
  let refusal='';try { await pool.runNode({runId:record.dag.runId,attemptId,node:record.dag.nodes[0],botSnapshot:record.snapshots[''],runDir:record.runDir,attemptDir,inputsPath:env.BOTMUX_GOAL_INPUTS_PATH,outputDir:env.BOTMUX_GOAL_OUTPUT_DIR,env,chatBinding:{larkAppId:SOURCE,chatId:'private-origin'},timeoutMs:5000} as any); } catch(error) { refusal=String(error); }
  expect(refusal).toMatch(/v3 ephemeral pool.*durable.*owner/);
  expect(Object.values((await state())?.records??{})).toHaveLength(0);
  expect(lines(wireTrace).filter(event=>event.path.endsWith('/reserve'))).toHaveLength(0);
  expect(lines(nativeTrace).filter(event=>event.type==='native_input')).toHaveLength(0);
 });
 it('S4 old boot settlement retries exact old grant, hydrates source, and late callbacks cannot release its queued successor', async()=>{
  const first=authorize('boot-late-first'),cached=botmuxExecutionCapacityPort(RECEIVER)!;
  const firstCancel=new AbortController(),pool=nativePool(cached,true);
  const running=runWorkflow(first.dag,{runNode:pool.runNode,resolveBotSnapshot:()=>first.snapshots[''] as any,attemptLeaseProvider:createBotmuxAttemptLeaseProvider(),executionCapacity:cached,validateManifest:validate},{...options(first),cancelSignal:firstCancel.signal});
  await until(()=>lines(nativeTrace).some(event=>event.type==='native_input'));
  const row=(Object.values((await state()).records) as any[])[0], grant={receiverBot:RECEIVER,subjectId:row.sessionId,requestId:row.inFlight[0].id,token:row.token,ownerEpoch:row.ownerEpoch};
  daemon=await command('turnover');const fresh=botmuxExecutionCapacityPort(RECEIVER)!;expect(fresh).not.toBe(cached);await fresh.validateReceiver!(RECEIVER);
  const second=authorize('boot-late-second'),secondCancel=new AbortController(),secondPool=nativePool(fresh,true);
  const waiting=runWorkflow(second.dag,{runNode:secondPool.runNode,resolveBotSnapshot:()=>second.snapshots[''] as any,attemptLeaseProvider:createBotmuxAttemptLeaseProvider(),executionCapacity:fresh,validateManifest:validate},{...options(second),cancelSignal:secondCancel.signal});
  await until(async()=>Object.values((await state()).records).some((r:any)=>r.subject?.runId===second.dag.runId&&r.phase==='waiting_for_capacity'));
  expect((await state()).records[grant.subjectId].token).toBe(grant.token);expect(lines(nativeTrace).filter(event=>event.type==='native_input')).toHaveLength(1);
  await expect(cached.beforeDispatch(grant,'input')).rejects.toThrow(/authentication|confirmed/);
  firstCancel.abort('first close');await running;
  await vi.waitFor(async()=>expect((await state()).records[grant.subjectId].token).toBeUndefined(),{timeout:6000});
  await until(()=>lines(nativeTrace).filter(event=>event.type==='native_input').length===2);
  const occupied=await state(),successor=(Object.values(occupied.records) as any[]).find(r=>r.subject?.runId===second.dag.runId)!;
  expect(successor.token).toBeTruthy();expect(successor.token).not.toBe(grant.token);expect(occupied.records[grant.subjectId].history).toHaveLength(1);
  const journal=join(first.runDir,'journal.ndjson'),proof=hash(journal),binding={runId:first.dag.runId,attemptId:'work#001/attempts/001',attemptDir:join(first.runDir,'work#001/attempts/001')};
  let completeFinalized=0,recoverFinalized=0;
  fresh.complete(grant,proof,()=>completeFinalized++);fresh.complete(grant,proof,()=>completeFinalized++);
  await vi.waitFor(()=>expect(completeFinalized).toBe(1),{timeout:6000});
  fresh.recoverClosed!(binding,proof,()=>recoverFinalized++);fresh.recoverClosed!(binding,proof,()=>recoverFinalized++);
  await vi.waitFor(()=>{expect(completeFinalized).toBe(1);expect(recoverFinalized).toBe(1);},{timeout:6000});await sleep(1100);
  const late=await state();expect(late.records[successor.sessionId].token).toBe(successor.token);expect(late.records[grant.subjectId].history).toHaveLength(1);expect(completeFinalized).toBe(1);expect(recoverFinalized).toBe(1);
  const completions=lines(wireTrace).filter(event=>event.path.endsWith('/complete')).map(event=>JSON.parse(event.body)).filter(body=>body.grant?.subjectId===grant.subjectId);
  expect(completions.length).toBeGreaterThan(0);for(const body of completions) expect(body.grant).toMatchObject(grant);
  secondCancel.abort('second cleanup');await waiting;await until(async()=>!Object.values((await state()).records).some((r:any)=>r.token));
  save('S4-late-callback',{grant,successor,occupied,late,completeFinalized,recoverFinalized,native:lines(nativeTrace),wire:lines(wireTrace),final:await state()});
 });
});
