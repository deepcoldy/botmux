// Independent process stages over real facade, native SQLite/journal/provider.
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { runWorkflow } from '../src/workflows/v3/runtime.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { readJournal } from '../src/workflows/v3/journal.js';
import { probeV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { spawnTsScript } from './helpers/ts-runner.js';
const spec=JSON.parse(readFileSync(process.argv[2],'utf8'));const APP='prefix_halfrelease';
registerBot({larkAppId:APP,larkAppSecret:'',apiOnly:true,cliId:'claude-code',executionConcurrency:{enabled:true,totalPerBot:1,defaultPerInitiator:10}});store.init(APP);
const baseDir=join(config.session.dataDir,'runs');mkdirSync(baseDir,{recursive:true});
const snapshot=()=>({larkAppId:APP,cliId:'claude-code' as const,workingDir:config.session.dataDir});
const dag=validateDag({runId:'closed-verdict-prefix',nodes:[{id:'work',type:'goal',goal:'exact no-replay original'}]});
const children:any[]=[];const childBirths=new Map<number,any>();
function procBirth(pid:number){try{const raw=readFileSync(`/proc/${pid}/stat`,'utf8');const fields=raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/);return {pid,state:fields[0],ppid:Number(fields[1]),start:fields[19]};}catch{return null;}}
const nativeProvider=createBotmuxAttemptLeaseProvider();
const pool=createEphemeralPool({resolveLarkAppSecret:()=>'private',quiesceMs:1,manifestPollMs:10,manifestSettleMs:1,factory:{spawn(options){const c=spawnTsScript(join(process.cwd(),'test/lifecycle-fake-worker.ts'),[],{cwd:process.cwd(),env:{...options.env,PROBE_NATIVE_TRACE_PATH:spec.trace},stdio:['ignore','pipe','pipe','ipc']});children.push(c);childBirths.set(c.pid!,procBirth(c.pid!));c.stdout?.on('data',()=>{});c.stderr?.on('data',x=>process.stderr.write(x));return {send:(m:any)=>c.send(m),on:(e:any,cb:any)=>c.on(e,cb),kill:(s:any)=>c.kill(s),get pid(){return c.pid;},stdout:c.stdout,stderr:c.stderr} as any;}}});
const journal=join(baseDir,dag.runId,'journal.ndjson');const binding={runId:dag.runId,attemptId:'work#001/attempts/001',attemptDir:join(baseDir,dag.runId,'work#001/attempts/001')};
const facts=()=>({state:store.readExecutionCapacityState(APP),sqlitePath:join(store.sessionStoreSqliteDir(APP),'sessions.db'),journal:readJournal(journal),fence:probeV3AttemptWorkerFence(binding.attemptDir,binding),leaseLookup:nativeProvider.lookup!(binding),binding,ownerBirth:procBirth(process.pid),children:children.map(c=>({birth:childBirths.get(c.pid!),currentBirth:procBirth(c.pid!),pid:c.pid,exitCode:c.exitCode,signalCode:c.signalCode,connected:c.connected,spawnargs:c.spawnargs}))});
const validate=async(path:string,dir:string)=>({ok:true,manifest:await readAndValidateManifest(path,dir)});
if(spec.stage==='seed'){
 let blocker:DatabaseSync|undefined;
 const outcome=await runWorkflow(dag,{runNode:pool.runNode,resolveBotSnapshot:snapshot,validateManifest:async(path,dir)=>{const result=await validate(path,dir);blocker=new DatabaseSync(join(store.sessionStoreSqliteDir(APP),'sessions.db'));blocker.exec("CREATE TRIGGER reject_half_release BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT,'half-release-fault'); END");return result;}},{baseDir});
 const faulted=facts();blocker?.exec('DROP TRIGGER reject_half_release');blocker?.close();
 if(spec.control) await new Promise(r=>setTimeout(r,1200));
 writeFileSync(spec.output,JSON.stringify({stage:spec.stage,outcome,faulted,...facts()},null,2));
 // Normal owned process exit models losing in-memory retry after the durable prefix.
 process.exit(0);
}
if(spec.stage==='recover'){
 const recoveryEntry=facts();let originalCalls=0;const rawErrors:any[]=[];
 const outcome=await runWorkflow(dag,{runNode:async()=>{originalCalls++;throw new Error('forbidden original replay');},resolveBotSnapshot:snapshot,validateManifest:validate},{baseDir});
 const before=facts();const queuedDag=validateDag({runId:'after-half-release',nodes:[{id:'next',type:'goal',goal:'new independent waiter'}]});const abort=new AbortController();
 let queuedSettled=false;const waiting=runWorkflow(queuedDag,{runNode:pool.runNode,resolveBotSnapshot:snapshot,validateManifest:validate},{baseDir,cancelSignal:abort.signal}).then(x=>{queuedSettled=true;return x;},error=>{rawErrors.push({name:error?.name,message:error?.message,stack:error?.stack});throw error;});
 await new Promise(r=>setTimeout(r,1200));const afterTicks=facts();const heldAfterRecovery=Object.values(store.readExecutionCapacityState(APP)!.records).filter(r=>r.subject?.runId===dag.runId&&r.token).length;
 const settledBeforeManual=queuedSettled;
 const capacity=createBotmuxExecutionCapacityPort(APP,{leaseProvider:createBotmuxAttemptLeaseProvider()});let finalized=0;const proof=createHash('sha256').update(readFileSync(journal)).digest('hex');const repaired=capacity.recoverClosed!(binding,proof,()=>finalized++);
 // Finite observation, not a fabricated ACK: if release never converges, abort
 // the actual waiting workflow and join its real native outcome before saving.
 const observationStarted=Date.now();const observationBudgetMs=4000;
 while(!queuedSettled&&Date.now()-observationStarted<observationBudgetMs)await new Promise(r=>setTimeout(r,20));
 const queuedSettledBeforeAbort=queuedSettled;const finiteBeforeAbort=facts();
 if(!queuedSettled)abort.abort('finite P01 native release observation expired');
 const queuedOutcome=await waiting;writeFileSync(spec.output,JSON.stringify({stage:spec.stage,outcome,originalCalls,recoveryEntry,before,afterTicks,heldAfterRecovery,queuedSettledBeforeManual:settledBeforeManual,manual:{repaired,finalized,proof},finiteObservation:{observationBudgetMs,elapsedMs:Date.now()-observationStarted,queuedSettledBeforeAbort,cleanupAbortIssued:!queuedSettledBeforeAbort,beforeAbort:finiteBeforeAbort},rawErrors,queuedOutcome,final:facts()},null,2));process.exit(0);
}
throw new Error('unknown private stage');
