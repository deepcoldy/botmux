import {listInternalActiveRecords,updateInternalActiveRecord} from './internal-task-active-records.js';
import { createHash } from 'node:crypto';
import { existsSync,mkdirSync,readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import type { PlatformAuthorizationReadyReceipt } from '../core/platform-authorization-request.js';
import type { InternalTaskExecutor } from './internal-task-authority.js';
export interface InternalTaskBlockRequest { kind:'authentication'|'confirmation'; provider?:'lark-cli'|'bytedcli'|'meego'|'codebase'|'bitscli'; scopes?:string[]; tenant?:string; question?:string }
export interface InternalTaskBlockRecord {
 version:1;id:string;parentTaskId:string;taskId:string;planRevision:number;attempt:number;
 executor:InternalTaskExecutor; request:InternalTaskBlockRequest;
 scopeReceipt?:PlatformAuthorizationReadyReceipt;
 continuation?:{turnId:string;workerGeneration:number;phase:'reserved'|'submitted'|'dispatch_unknown';at:number};
 phase:'waiting'|'ready'|'consumed'|'cancelled'|'needs_recovery'; createdAt:number;updatedAt:number;
}
const digest=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
export function validateInternalTaskBlockRequest(v:unknown):asserts v is InternalTaskBlockRequest {
 if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('invalid_internal_block');
 const r=v as Record<string,unknown>;
 if(Object.keys(r).some(k=>!['kind','provider','scopes','tenant','question'].includes(k))||!['authentication','confirmation'].includes(String(r.kind)))throw new Error('invalid_internal_block');
 if(r.kind==='authentication'&&(!['lark-cli','bytedcli','meego','codebase','bitscli'].includes(String(r.provider))||r.question!==undefined))throw new Error('invalid_internal_auth_block');
 if(r.kind==='confirmation'&&(typeof r.question!=='string'||!r.question.trim()||r.question.length>4000||r.provider!==undefined||r.scopes!==undefined||r.tenant!==undefined))throw new Error('invalid_internal_confirmation_block');
 if(r.scopes!==undefined&&(!Array.isArray(r.scopes)||r.scopes.length>128||r.scopes.some(s=>typeof s!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/.test(s))))throw new Error('invalid_internal_auth_scopes');
 if(r.tenant!==undefined&&(r.provider!=='meego'||typeof r.tenant!=='string'||!/^[a-z0-9_-]{1,64}$/.test(r.tenant)))throw new Error('invalid_internal_auth_tenant');
}
/** Durable non-terminal wait, never a business RESULT or permission grant.
 * Readiness is supplied by the existing authentication/confirmation service.
 * A replaced executor cannot consume another native tool's checkpoint. */
export class InternalTaskBlockedStore {
 private dir:string;
 constructor(dataDir:string,readonly appId:string){this.dir=join(dataDir,'internal-task-blocked-v1',digest(appId));}
 private path(id:string){if(!/^[a-f0-9]{64}$/.test(id))throw new Error('invalid_internal_block_id');return join(this.dir,`${id}.json`);}
 read(id:string):InternalTaskBlockRecord|undefined{const p=this.path(id);if(!existsSync(p))return;const r=JSON.parse(readFileSync(p,'utf8')) as InternalTaskBlockRecord;
  if(r.version!==1||r.id!==id||r.executor.appId!==this.appId||!['waiting','ready','consumed','cancelled','needs_recovery'].includes(r.phase))throw new Error('corrupt_internal_block');validateInternalTaskBlockRequest(r.request);return r;}
 private mutate(id:string,fn:(r:InternalTaskBlockRecord|undefined)=>InternalTaskBlockRecord){mkdirSync(this.dir,{recursive:true,mode:0o700});return withFileLockSync(this.path(id),()=>{const old=this.read(id),next=fn(old);if(next!==old)atomicWriteFileSync(this.path(id),JSON.stringify(next),{mode:0o600,durable:true,followTargetSymlink:false});updateInternalActiveRecord(this.dir,next.id,['waiting','ready','needs_recovery'].includes(next.phase));return structuredClone(next);});}
 create(input:Omit<InternalTaskBlockRecord,'version'|'id'|'phase'|'createdAt'|'updatedAt'>,now=Date.now()):InternalTaskBlockRecord {
  validateInternalTaskBlockRequest(input.request);
  if(input.executor.appId!==this.appId||!Number.isSafeInteger(input.executor.workerGeneration)||input.executor.workerGeneration<1)throw new Error('invalid_internal_block_executor');
  mkdirSync(this.dir,{recursive:true,mode:0o700});
  this.ensureOutgoingIndex();
  const index=join(this.dir,`${digest(input)}.index`);
  return withFileLockSync(index,()=>{
   let cycle=1;
   if(existsSync(index)){
    const saved=JSON.parse(readFileSync(index,'utf8')) as {cycle:number;id:string};
    if(!Number.isSafeInteger(saved.cycle)||saved.cycle<1||saved.id!==digest([input,saved.cycle]))throw new Error('corrupt_internal_block_index');
    const previous=this.read(saved.id);if(!previous)throw new Error('internal_block_checkpoint_missing');
    if(previous.phase!=='consumed')return previous;
    cycle=saved.cycle+1;
   } else {
    // Recover an orphan record written before its index. Never reuse a
    // consumed identity: the parent may already have its RESUMED tombstone.
    while(cycle<=1024){
      const orphan=this.read(digest([input,cycle]));
      if(!orphan||orphan.phase!=='consumed')break;
      cycle++;
    }
    if(cycle>1024)throw new Error('internal_block_index_recovery_required');
   }
   const id=digest([input,cycle]);
   // Publish an exact session reference before the checkpoint. A crash here
   // leaves an empty reference and cannot have dispatched a native call.
   const directory=this.sessionDirectory(input.executor.sessionId);mkdirSync(directory,{recursive:true,mode:0o700});
   const reference=join(directory,id);
   if(!existsSync(reference))atomicWriteFileSync(reference,id,{mode:0o600,durable:true,followTargetSymlink:false});
   const next=this.mutate(id,old=>old??{...structuredClone(input),version:1,id,phase:'waiting',createdAt:now,updatedAt:now});
   atomicWriteFileSync(index,JSON.stringify({cycle,id}),{mode:0o600,durable:true,followTargetSymlink:false});return next;
  });
 }
 transition(id:string,phase:'ready'|'cancelled'|'needs_recovery',now=Date.now()):InternalTaskBlockRecord{return this.mutate(id,r=>{if(!r)throw new Error('internal_block_missing');if(r.phase==='cancelled'||r.phase==='consumed'||r.phase==='needs_recovery')return r;if(phase==='ready'&&r.phase!=='waiting')return r;return{...r,phase,updatedAt:now};});}
 consume(id:string,executor:InternalTaskExecutor,now=Date.now()):InternalTaskBlockRecord{return this.mutate(id,r=>{if(!r||canonicalJson(r.executor)!==canonicalJson(executor))throw new Error('internal_block_executor_changed');if(r.phase==='consumed')return r;if(r.phase!=='ready')throw new Error('internal_block_not_ready');return{...r,phase:'consumed',updatedAt:now};});}
 recordScopeReceipt(id:string,receipt:PlatformAuthorizationReadyReceipt):void {
  this.mutate(id,r=>{if(!r)throw new Error('internal_block_missing');if(!['waiting','ready'].includes(r.phase))return r;
   return{...r,scopeReceipt:structuredClone(receipt),updatedAt:Date.now()};});
 }
 /** At-most-once native input claim, durable before worker IPC. Unknown sends
  * are never replayed, including after host restart. */
 claimContinuation(id:string,executor:InternalTaskExecutor,turnId:string,now=Date.now()):boolean {
  let claimed=false;
  this.mutate(id,r=>{if(!r)throw new Error('internal_block_missing');if(canonicalJson(r.executor)!==canonicalJson(executor)||r.phase!=='ready'||r.continuation)return r;
   if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(turnId)||turnId===executor.turnId)throw new Error('invalid_internal_continuation_turn');
   // Keep a durable lookup by predecessor. Reserve may already have sent
   // input when the host dies. An older terminal cannot attest that input.
   this.indexContinuation(executor,id,turnId);
   claimed=true;return{...r,continuation:{turnId,workerGeneration:executor.workerGeneration,phase:'reserved',at:now},updatedAt:now};});return claimed;
 }
 finishContinuation(id:string,outcome:'submitted'|'dispatch_unknown',now=Date.now()):void {
  this.mutate(id,r=>{if(!r?.continuation)throw new Error('internal_continuation_unclaimed');
   if(r.continuation.phase!=='reserved'||r.phase==='cancelled'||r.phase==='needs_recovery')return r;
   return{...r,phase:'consumed',continuation:{...r.continuation,phase:outcome},updatedAt:now};});
 }
 private outgoingPath(executor:InternalTaskExecutor):string {
  return join(this.dir,'outgoing-'+digest(executor)+'.json');
 }
 private indexContinuation(executor:InternalTaskExecutor,id:string,turnId:string):void {
  const data=JSON.stringify({executor,blockId:id,turnId});
  for(const path of [this.outgoingPath(executor),join(this.dir,'incoming-'+digest([executor.sessionId,turnId])+'.json')]){
   withFileLockSync(path,()=>{
    if(existsSync(path)){
     if(readFileSync(path,'utf8')!==data)throw new Error('internal_continuation_fence_conflict');
    }else atomicWriteFileSync(path,data,{mode:0o600,durable:true,followTargetSymlink:false});
   });
  }
 }
 hasOutgoingContinuation(executor:InternalTaskExecutor,indexedAdmission=false):boolean {
  if(!existsSync(this.dir))return false;
  this.ensureOutgoingIndex();
  const path=this.outgoingPath(executor);
  if(!existsSync(path)){
   // If a legacy record has no recoverable owner, do not infer the absence
   // of a send for an unindexed pre-upgrade executor from that damaged row.
   if(existsSync(join(this.dir,'unattributed-corruption'))&&!indexedAdmission)
    throw new Error('internal_continuation_history_unverified');
   return false;
  }
  const fence=JSON.parse(readFileSync(path,'utf8')) as {executor:InternalTaskExecutor;blockId:string;turnId:string};
  if(canonicalJson(fence.executor)!==canonicalJson(executor))throw new Error('internal_continuation_fence_corrupt');
  return withFileLockSync(this.path(fence.blockId),()=>{
   const record=this.read(fence.blockId);
   if(!record||canonicalJson(record.executor)!==canonicalJson(executor))throw new Error('internal_continuation_record_missing');
   if(!record.continuation)return false; // index committed but no send reservation
   if(record.continuation.turnId!==fence.turnId)throw new Error('internal_continuation_fence_conflict');
   return true;
  });
 }
 private ensureOutgoingIndex():void {
  const ready=join(this.dir,'outgoing-v1.ready');
  if(!existsSync(ready))withFileLockSync(ready,()=>{
   if(existsSync(ready))return;
   for(const r of this.list(id=>{
    // Preserve the damaged file and record its id for operator reconciliation.
    atomicWriteFileSync(join(this.dir,'unattributed-corruption'),id,{mode:0o600,durable:true,followTargetSymlink:false});
   }))if(r.continuation)this.indexContinuation(r.executor,r.id,r.continuation.turnId);
   atomicWriteFileSync(ready,'1',{mode:0o600,durable:true,followTargetSymlink:false});
  });
 }
 continuationFor(sessionId:string,turnId:string):InternalTaskBlockRecord|undefined {
  if(!existsSync(this.dir))return;
  this.ensureOutgoingIndex();
  const path=join(this.dir,'incoming-'+digest([sessionId,turnId])+'.json');
  if(!existsSync(path))return;
  const {blockId}=JSON.parse(readFileSync(path,'utf8')) as {blockId:string};
  const r=this.read(blockId);
  return r?.executor.sessionId===sessionId&&r.continuation?.turnId===turnId
    &&r.phase!=='cancelled'&&r.phase!=='needs_recovery'?r:undefined;
 }
 list(onError?:(id:string,error:unknown)=>void):InternalTaskBlockRecord[]{if(!existsSync(this.dir))return[];const rows:InternalTaskBlockRecord[]=[];for(const n of readdirSync(this.dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){try{const row=this.read(n.slice(0,-5));if(row)rows.push(row);}catch(error){if(!onError)throw error;onError(n.slice(0,-5),error);}}return rows;}
 listActive(onError?:(id:string,error:unknown)=>void):InternalTaskBlockRecord[]{return listInternalActiveRecords({directory:this.dir,onError,scan:()=>this.list(onError),read:id=>this.read(id),key:r=>r.id,active:r=>['waiting','ready','needs_recovery'].includes(r.phase)});}
 private sessionDirectory(sessionId:string):string{return join(this.dir,'by-session',digest(sessionId));}
 activeForSession(sessionId:string,indexedAdmission=false):InternalTaskBlockRecord[]{
  if(indexedAdmission){
   const directory=this.sessionDirectory(sessionId);if(!existsSync(directory))return [];
   const rows:InternalTaskBlockRecord[]=[];for(const id of readdirSync(directory)){
    if(!/^[a-f0-9]{64}$/.test(id))continue;const r=this.read(id);if(!r)continue;
    if(r.executor.sessionId!==sessionId)throw new Error('internal_block_session_mismatch');
    if(['waiting','ready','needs_recovery'].includes(r.phase))rows.push(r);
   }return rows;
  }
  return this.listActive().filter(r=>r.executor.sessionId===sessionId&&['waiting','ready','needs_recovery'].includes(r.phase));}
}
