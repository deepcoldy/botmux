import type {InternalHostUsageSummary} from './internal-task-usage-summary.js';
import {queryUsageLedger,type UsageLedgerSample} from './usage-analytics.js';
import {InternalParentWaitStore} from '../core/internal-parent-wait.js';
import type {InternalTaskControl} from '../core/internal-task-control.js';
import type {InternalTaskRuntimeStore} from '../core/internal-task-runtime-store.js';
import {readInternalWorkerBindings} from './internal-task-transport.js';
import * as sessionStore from './session-store.js';
function observed(samples:UsageLedgerSample[]) {
 if(!samples.length)return null;
 return {records:samples.length,inputTokens:samples.reduce((n,r)=>n+r.inputTokens,0),outputTokens:samples.reduce((n,r)=>n+r.outputTokens,0),
  cacheReadTokens:samples.reduce((n,r)=>n+r.cacheReadTokens,0),cacheCreateTokens:samples.reduce((n,r)=>n+r.cacheCreateTokens,0),
  costCny:samples.every(r=>r.costCny!==null)?samples.reduce((n,r)=>n+r.costCny!,0):null};
}
interface Association {role:'parent'|'child';appId:string;sessionId:string|null;nativeSessionId:string|null;taskId?:string;attempt?:number;planRevision?:number;deployment:'local'|'remote'|'unknown';hostUsage?:InternalHostUsageSummary;}
/** Read-only task correlation, reusing the existing ledger parser and durable
 * host identities. Settlement deltas are not model-request instrumentation. */
export async function exportInternalTaskUsage(input:{dataDir:string;appId:string;hostId:string;parentTaskId:string;control:InternalTaskControl;runtime:InternalTaskRuntimeStore;
 isLocalApp:(appId:string)=>boolean;now?:number;ledgerDirs?:readonly string[];
 getSession?:(sessionId:string)=>{cliSessionId?:string;larkAppId?:string}|undefined;
}) {
 const now=input.now??Date.now(),origin=input.control.origin(input.parentTaskId);
 if(!origin||origin.appId!==input.appId)throw new Error('unknown_internal_usage_parent');
 const milestones=input.control.milestones(input.parentTaskId),warnings:string[]=[];
 const waits=new InternalParentWaitStore(input.dataDir).list(()=>warnings.push('corrupt_wait_record')).filter(w=>w.parentTaskId===input.parentTaskId&&w.turn.larkAppId===input.appId);
 const native=(id:string,appId:string)=>{try{const s=(input.getSession??sessionStore.getSession)(id);return s?.larkAppId===appId?s.cliSessionId??null:null;}catch{warnings.push('native_session_lookup_unavailable');return null;}};
 const associations:Association[]=[{role:'parent',appId:input.appId,sessionId:origin.sessionId,nativeSessionId:native(origin.sessionId,input.appId)??waits[0]?.execution.nativeSessionId??null,deployment:'local'}];
 for(const execution of input.runtime.inspectExecutionFacts(input.parentTaskId)){
  // Historical producers may have moved or been disabled. Never infer a
  // local binding from a failed lookup or discard unrelated observations.
  let deployment:Association['deployment'];
  try { deployment=input.isLocalApp(execution.producerId)?'local':'remote'; }
  catch { deployment='unknown'; warnings.push('deployment_unavailable:'+execution.producerId); }
  const binding=deployment==='local'?readInternalWorkerBindings(input.dataDir,execution.producerId,input.appId,input.parentTaskId).find(b=>b.offer.taskId===execution.taskId&&b.offer.attempt===execution.attempt&&b.offer.planRevision===execution.revision):undefined;
  associations.push({role:'child',appId:execution.producerId,sessionId:binding?.sessionId??execution.usage?.sessionId??null,nativeSessionId:binding?native(binding.sessionId,execution.producerId):execution.usage?.nativeSessionId??null,hostUsage:execution.usage,
   taskId:execution.taskId,attempt:execution.attempt,planRevision:execution.revision,deployment});
 }
 const identities=new Set(associations.filter(a=>a.sessionId&&a.deployment==='local').map(a=>`${a.appId}\0${a.sessionId}`)),samples:UsageLedgerSample[]=[];
 const since=milestones.acceptedAt??waits.map(w=>w.preparedAt).sort((a,b)=>a-b)[0]??null;
 let coverage:unknown=null;
 if(since!==null){try{const report=await queryUsageLedger({from:new Date(Math.min(since,now)).toISOString(),to:new Date(now+1).toISOString(),timeZone:'UTC'},
  {ledgerDirs:input.ledgerDirs,now:new Date(now),onSample:sample=>{if(identities.has(`${sample.bot}\0${sample.sessionId}`))samples.push(sample);}});coverage=report.coverage;}catch(error){warnings.push(error instanceof Error?error.message:'usage_ledger_unavailable');}}
 else warnings.push('historical_task_start_timestamp_missing');
 const hostObserved=associations.filter(a=>a.deployment!=='local').flatMap(a=>a.hostUsage?.observed?[a.hostUsage.observed]:[]);
 const localObserved=observed(samples),parts=[...(localObserved?[localObserved]:[]),...hostObserved];
 const combined=parts.length?{records:parts.reduce((n,p)=>n+p.records,0),inputTokens:parts.reduce((n,p)=>n+p.inputTokens,0),outputTokens:parts.reduce((n,p)=>n+p.outputTokens,0),cacheReadTokens:parts.reduce((n,p)=>n+p.cacheReadTokens,0),cacheCreateTokens:parts.reduce((n,p)=>n+p.cacheCreateTokens,0),costCny:parts.every(p=>p.costCny!==null)?parts.reduce((n,p)=>n+p.costCny!,0):null}:null;
 const phase=(name:string,from:number|null,to:number|null,sessionId=origin.sessionId)=>({phase:name,from,to,
  modelCalls:null,requestCoverage:'unknown' as const,observedLedgerDeltas:from===null||to===null?null:observed(samples.filter(s=>s.bot===input.appId&&s.sessionId===sessionId&&s.ts>=from&&s.ts<to))});
 const timeline=[phase('planning',null,milestones.acceptedAt),...waits.flatMap(w=>[
  phase('dispatch',milestones.revisions.find(r=>r.revision===w.planRevision)?.acceptedAt??milestones.acceptedAt,w.preparedAt),
  phase('park_transition',w.preparedAt,w.terminalAt??null),
  phase('waiting',w.terminalAt??null,w.wake?.issuedAt??(w.phase==='waiting'?now:null)),
  phase('wake_transition',w.wake?.issuedAt??null,w.wake?.acceptedAt??null),
  phase('review_delivery',w.wake?.acceptedAt??null,w.delivery?.deliveredAt??(w.phase==='resumed'?now:null)),
 ])];
 return {schema:'botmux.internal-task-usage.v1',hostId:input.hostId,appId:input.appId,parentTaskId:input.parentTaskId,generatedAt:now,
  measurement:{source:'usage-ledger',tokenSemantics:'uncached_input_plus_separate_cache_buckets',timestampSemantics:'ledger_settlement_not_model_request',modelCalls:null,requestCoverage:'unknown',zeroWaitTokenProof:'unknown',planningStart:'not_instrumented',phaseWindowSemantics:'per_wait_record_windows_not_additive'},
  window:{from:since,to:now},milestones,timeline,
  associations:associations.map(a=>({...a,attribution:a.role==='parent'?'session_window_may_include_other_turns':'dedicated_execution_session',
   observedLedgerDeltas:a.deployment!=='local'?(a.hostUsage?.observed??null):observed(samples.filter(s=>s.bot===a.appId&&s.sessionId===a.sessionId)),
   coverage:a.deployment==='unknown'?'deployment_unknown':a.deployment==='remote'?(a.hostUsage?'remote_host_observation_only':'remote_host_summary_not_received'):a.sessionId?'ledger_observation_only':'execution_session_not_created'})),
  nativeWaitBindings:waits.map(w=>({planRevision:w.planRevision,turn:w.turn,execution:w.execution,phase:w.phase,wake:w.wake,preparedAt:w.preparedAt,terminalAt:w.terminalAt,delivery:w.delivery})),
  executionTimeline:input.runtime.inspectExecutionFacts(input.parentTaskId).map(e=>({taskId:e.taskId,attempt:e.attempt,planRevision:e.revision,producerAppId:e.producerId,attemptedAt:e.attemptedAt??null,offeredAt:e.offeredAt??null,lastActivityAt:e.lastActivityAt??null,timedOutAt:e.timedOutAt??null})),
  observedTotals:combined,totalCoverage:'partial_observations_only',coverage,warnings};
}

/** Called by the host for its own isolated worker session, not from model JSON. */
export async function collectInternalWorkerUsage(input:{hostId:string;appId:string;sessionId:string;nativeSessionId?:string;createdAt:string;now?:number;ledgerDirs?:readonly string[]}):Promise<InternalHostUsageSummary> {
 const now=input.now??Date.now(),start=Date.parse(input.createdAt),from=Number.isSafeInteger(start)&&start>=0&&start<=now?start:null;
 const summary:InternalHostUsageSummary={schema:'botmux.internal-host-usage.v1',hostId:input.hostId,sessionId:input.sessionId,nativeSessionId:input.nativeSessionId&&/^[A-Za-z0-9_.:-]{1,256}$/.test(input.nativeSessionId)?input.nativeSessionId:null,
  snapshotAt:now,from,modelCalls:null,requestCoverage:'unknown',coverage:'unavailable',observed:null};
 if(from===null)return summary;
 const samples:UsageLedgerSample[]=[];
 try{await queryUsageLedger({from:new Date(from).toISOString(),to:new Date(now+1).toISOString(),timeZone:'UTC'},
  {ledgerDirs:input.ledgerDirs,now:new Date(now),onSample:s=>{if(s.bot===input.appId&&s.sessionId===input.sessionId)samples.push(s);}});
  summary.coverage='ledger_observation_only';summary.observed=observed(samples);
 }catch{/* Coverage remains unavailable; never export a local path or raw error. */}
 return summary;
}
