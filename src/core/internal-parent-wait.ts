import { compactInternalRecords, readHotRecord, terminalReceipt, visitTerminalReceipts } from '../services/internal-task-terminal-records.js';
import {listInternalActiveRecords,updateInternalActiveRecord} from '../services/internal-task-active-records.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

export interface InternalWaitTurn { larkAppId: string; sessionId: string; turnId: string; dispatchAttempt?: number }
export interface InternalWaitOrigin {
  chatId: string; rootMessageId?: string; sourceMessageId: string;
  requesterOpenId: string;
  /** Host-owned reference only. Never credentials, OAuth tokens or cookies. */
  authContextRef: string;
}
export interface InternalWaitExecution { workerGeneration: number; nativeSessionId: string; nativeTurnId: string; runtimeBindingId: string }
export interface InternalWakeDispatch { sessionId: string; workerGeneration: number; dispatchAttempt: number; bootId: string }
export interface InternalWaitRequest {
  parentTaskId: string; planRevision: number; turn: InternalWaitTurn;
  origin: InternalWaitOrigin; execution: InternalWaitExecution;
}
export interface InternalParentWaitRecord extends InternalWaitRequest {
  format: 1; version: number;
  phase: 'stopping' | 'waiting' | 'wake_pending' | 'issuing' | 'resumed' | 'delivered' | 'aborted' | 'cancelled_waiting_delivery';
  preparedAt: number; updatedAt: number;
  stopRequestId: string;
  stopFailure?: string;
  stopAttempts?: number;
  nextStopAttemptAt?: number;
  terminalAt?: number;
  reconciliation?: { stage: 'stop' | 'wake'; reason: string; observedAt: number };
  wake?: { intentId: string; stableTurnId: string; issuedAt?: number; acceptedAt?: number; dispatch?: InternalWakeDispatch;
    execution?: { sessionId: string; dispatchAttempt?: number; workerGeneration: number } };
  cancellation?: { turn: InternalWaitTurn; workerGeneration: number; requestedAt: number };
  delivery?: { messageId: string; deliveredAt: number };
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
interface ParentOwnership {
  version:1; appId:string; parentTaskId:string;
  heads:Record<string,{request:InternalWaitRequest;preparedAt:number}>;
  claims:Record<string,{turn:InternalWaitTurn;stableTurnId:string;intentId?:string;phase?:'claimed'|'accepted'|'refused';
    claimedAt?:number;acceptedAt?:number;dispatch?:InternalWakeDispatch;execution?:NonNullable<InternalParentWaitRecord['wake']>['execution']}>;
}
const dutyKey=(origin:InternalWaitOrigin)=>hash([origin.chatId,origin.rootMessageId??null,origin.sourceMessageId,origin.requesterOpenId,origin.authContextRef]);
const tuple = (key: InternalWaitTurn) => [key.larkAppId, key.sessionId, key.turnId, key.dispatchAttempt ?? null];
const wakeTurnId = (request: InternalWaitRequest, intentId: string) =>
  `trg_runas_internal_${hash([request.turn.larkAppId, request.parentTaskId, intentId])}`;

/** A resumed projection alone cannot prove that this executor owns delivery.
 * The original plan revision may have advanced after an accepted continuation. */
function verifyResumedOwner(row: InternalParentWaitRecord, head: ParentOwnership['heads'][string],
  document: ParentOwnership, claim: ParentOwnership['claims'][string] | undefined): void {
  const wake = row.wake;
  if (row.phase !== 'resumed' || !wake?.execution) return;
  const request = head.request;
  const dispatch = wake.dispatch;
  if (row.parentTaskId !== document.parentTaskId || request.parentTaskId !== row.parentTaskId
    || row.turn.larkAppId !== document.appId || dutyKey(request.origin) !== dutyKey(row.origin)
    || !sameExecution(request.execution, row.execution) || head.preparedAt !== row.preparedAt
    || !Number.isSafeInteger(request.planRevision) || request.planRevision < 1 || request.planRevision > row.planRevision
    || !claim || claim !== document.claims[hash(wake.intentId)] || claim.phase !== 'accepted'
    || !wake.intentId || claim.intentId !== wake.intentId || claim.stableTurnId !== wake.stableTurnId
    || wake.stableTurnId !== wakeTurnId(row, wake.intentId) || claim.acceptedAt !== wake.acceptedAt
    || claim.claimedAt !== wake.issuedAt || !isDeepStrictEqual(claim.execution, wake.execution)
    || !isDeepStrictEqual(claim.dispatch, dispatch)
    || (dispatch && (dispatch.sessionId !== wake.execution.sessionId || dispatch.workerGeneration !== wake.execution.workerGeneration
      || dispatch.dispatchAttempt !== wake.execution.dispatchAttempt))) {
    throw new Error('inconsistent internal wake ownership');
  }
}
function sameExecution(a: InternalWaitExecution, b: InternalWaitExecution): boolean {
  return a.workerGeneration === b.workerGeneration && a.nativeSessionId === b.nativeSessionId && a.nativeTurnId === b.nativeTurnId && a.runtimeBindingId === b.runtimeBindingId;
}
function validateKey(key: InternalWaitTurn): void {
  if (![key.larkAppId, key.sessionId, key.turnId].every(x => typeof x === 'string' && x.trim())
    || (key.dispatchAttempt !== undefined && (!Number.isSafeInteger(key.dispatchAttempt) || key.dispatchAttempt < 1))) throw new Error('invalid internal wait turn');
}
function validateExecution(execution: InternalWaitExecution): void {
  if (!execution || ![execution.nativeSessionId, execution.nativeTurnId, execution.runtimeBindingId].every(x => typeof x === 'string' && x.trim())
    || !Number.isSafeInteger(execution.workerGeneration) || execution.workerGeneration < 0) throw new Error('invalid native acceptance execution');
}
function validateRequest(request: InternalWaitRequest): void {
  validateKey(request.turn);
  if (![request.parentTaskId, request.origin.chatId, request.origin.sourceMessageId, request.origin.requesterOpenId, request.origin.authContextRef,
    request.execution.nativeSessionId, request.execution.nativeTurnId, request.execution.runtimeBindingId].every(x => typeof x === 'string' && x.trim())
    || !Number.isSafeInteger(request.planRevision) || request.planRevision < 1 || !Number.isSafeInteger(request.execution.workerGeneration) || request.execution.workerGeneration < 0) throw new Error('invalid internal wait authority');
}
/** How old a directory stamp must be before "same stamp" proves "no change".
 * Kernels stamp files with a clock that advances once per tick (1-10 ms), and
 * some filesystems keep whole (or even) seconds only. */
const STAMP_SETTLE_MS = 100, WHOLE_SECOND_STAMP_SETTLE_MS = 2_050;
/** One fsynced record owns both deferred delivery and the exact stopped executor.
 * No `final` receipt is fabricated. The original obligation lasts until an actual
 * provider delivery receipt is recorded, including after a wake was accepted. */
export class InternalParentWaitStore {
  private readonly directory: string;
  constructor(readonly dataDir: string) { this.directory = join(dataDir, 'internal-parent-wait-v1'); }
  private path(key: InternalWaitTurn): string { validateKey(key); return join(this.directory, `${hash(tuple(key))}.json`); }
  read(key: InternalWaitTurn): InternalParentWaitRecord | undefined {
    const path = this.path(key);
    const hot = readHotRecord(path);
    if (hot !== undefined) return this.decode(hot, key);
    const receipt = terminalReceipt(this.directory, hash(tuple(key)));
    if (receipt === undefined) return undefined;
    const record = this.decode(receipt, key);
    if (!['delivered', 'aborted'].includes(record.phase)) throw new Error('invalid wait receipt');
    return record;
  }
  private decode(raw: string, key: InternalWaitTurn): InternalParentWaitRecord {
    const record = JSON.parse(raw) as InternalParentWaitRecord;
    validateRequest(record);
    if (record.format !== 1 || JSON.stringify(tuple(record.turn)) !== JSON.stringify(tuple(key)) || !Number.isSafeInteger(record.version)
      || !['stopping', 'waiting', 'wake_pending', 'issuing', 'resumed', 'delivered', 'aborted', 'cancelled_waiting_delivery'].includes(record.phase)) throw new Error('corrupt internal parent wait; refusing reset');
    return record;
  }
  private mutate(key: InternalWaitTurn, change: (record: InternalParentWaitRecord | undefined) => InternalParentWaitRecord): InternalParentWaitRecord {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    return withFileLockSync(this.path(key), () => {
      const previous = this.read(key), next = change(previous);
      if (next === previous) return structuredClone(next);
      next.version = (previous?.version ?? 0) + 1;
      atomicWriteFileSync(this.path(key), `${JSON.stringify(next)}\n`, { mode: 0o600, durable: true, followTargetSymlink: false });
      updateInternalActiveRecord(this.directory,JSON.stringify(next.turn),!['delivered','aborted'].includes(next.phase));
      return structuredClone(next);
    });
  }
  private ownershipPath(record:Pick<InternalWaitRequest,'turn'|'parentTaskId'>):string {
    return join(this.dataDir,'internal-parent-ownership-v1',`${hash([record.turn.larkAppId,record.parentTaskId])}.json`);
  }
  private ownership(record:InternalWaitRequest):ParentOwnership {
    const path=this.ownershipPath(record);
    if(existsSync(path)){
      const document=JSON.parse(readFileSync(path,'utf8')) as ParentOwnership;
      if(document.version!==1||document.appId!==record.turn.larkAppId||document.parentTaskId!==record.parentTaskId||!document.heads||!document.claims)throw new Error('invalid parent ownership');
      return document;
    }
    // One-time migration of pre-ownership waits. No historical projection is
    // erased: accepted/unknown executions remain evidence and delivery duties.
    const document:ParentOwnership={version:1,appId:record.turn.larkAppId,parentTaskId:record.parentTaskId,heads:{},claims:{}};
    for(const row of this.listActive().filter(r=>r.turn.larkAppId===record.turn.larkAppId&&r.parentTaskId===record.parentTaskId)){
      const key=dutyKey(row.origin),old=document.heads[key];
      if(!old||row.planRevision>old.request.planRevision||row.planRevision===old.request.planRevision&&row.preparedAt>old.preparedAt)document.heads[key]={request:row,preparedAt:row.preparedAt};
      if(row.wake&&['issuing','resumed'].includes(row.phase)){
        const id=hash(row.wake.intentId),prior=document.claims[id];
        if(prior&&JSON.stringify(tuple(prior.turn))!==JSON.stringify(tuple(row.turn)))throw new Error('conflicting historical parent wake owners');
        document.claims[id]={turn:row.turn,stableTurnId:row.wake.stableTurnId,intentId:row.wake.intentId,
          phase:row.phase==='resumed'?'accepted':'claimed',claimedAt:row.wake.issuedAt,acceptedAt:row.wake.acceptedAt,dispatch:row.wake.dispatch,execution:row.wake.execution};
      }
    }
    return document;
  }
  private writeOwnership(record:InternalWaitRequest,document:ParentOwnership):void {
    atomicWriteFileSync(this.ownershipPath(record),JSON.stringify(document),{mode:0o600,durable:true,followTargetSymlink:false});
  }
  private withOwnership<T>(record:InternalWaitRequest,run:(document:ParentOwnership)=>T):T {
    const path=this.ownershipPath(record);mkdirSync(join(this.dataDir,'internal-parent-ownership-v1'),{recursive:true,mode:0o700});
    return withFileLockSync(path,()=>{const document=this.ownership(record);if(!existsSync(path))this.writeOwnership(record,document);return run(document);});
  }
  currentOwner(record:InternalWaitRequest):InternalParentWaitRecord|undefined {
    return this.withOwnership(record,document=>{
      const head=document.heads[dutyKey(record.origin)];if(!head)return;
      let current=this.read(head.request.turn)??this.materialize(head.request,head.preparedAt);
      if(['cancelled_waiting_delivery','delivered','aborted'].includes(current.phase))return current;
      const claims=Object.values(document.claims).filter(c=>JSON.stringify(tuple(c.turn))===JSON.stringify(tuple(current.turn)));
      if(claims.length>1)throw new Error('multiple wake claims for one native wait');
      const claim=claims[0];
      verifyResumedOwner(current,head,document,claim);
      if(!claim)return current;
      const intentId=claim.intentId??current.wake?.intentId;
      if(!intentId)throw new Error('wake claim missing intent; manual reconciliation required');
      // The claim journal is independent of the reconstructible wait projection.
      // Missing/rebuilt fields NEVER turn an unknown/accepted send into refusal.
      current=this.mutate(current.turn,previous=>{
        if(!previous)throw new Error('missing parent head');
        if(['cancelled_waiting_delivery','delivered','aborted'].includes(previous.phase))return previous;
        if(claim.phase==='refused'){
          if(previous.phase!=='issuing')return previous;
          return {...previous,phase:'wake_pending',reconciliation:undefined,wake:{intentId,stableTurnId:claim.stableTurnId}};
        }
        if(previous.phase==='resumed')return previous;
        const accepted=claim.phase==='accepted';
        if(!accepted&&previous.phase==='issuing')return previous;
        return {...previous,phase:accepted?'resumed':'issuing',wake:{intentId,stableTurnId:claim.stableTurnId,
          issuedAt:claim.claimedAt??head.preparedAt,...(claim.dispatch?{dispatch:claim.dispatch}:{}),
          ...(accepted?{acceptedAt:claim.acceptedAt??head.preparedAt,...(claim.execution?{execution:claim.execution}:{})}:{})}};
      });return current;
    });
  }
  isCurrentWakeOwner(key:InternalWaitTurn):boolean {
    const record=this.read(key);if(!record)return false;
    const head=this.currentOwner(record);return !!head&&JSON.stringify(tuple(head.turn))===JSON.stringify(tuple(key));
  }
  private materialize(request:InternalWaitRequest,now:number):InternalParentWaitRecord {
    return this.mutate(request.turn,previous=>{
      if(previous){
        if(previous.parentTaskId!==request.parentTaskId||previous.planRevision!==request.planRevision||!sameExecution(previous.execution,request.execution)
          ||JSON.stringify(previous.origin)!==JSON.stringify(request.origin))throw new Error('internal wait authority conflict');
        return previous;
      }
      return {...structuredClone(request),format:1,version:0,phase:'stopping',preparedAt:now,updatedAt:now,
        stopRequestId:`internal-park:${hash([tuple(request.turn),request.execution])}`};
    });
  }
  /** Only the daemon native-input callback writes these proofs. */
  recordNativeAcceptance(turn: InternalWaitTurn, execution: InternalWaitExecution): void {
    validateKey(turn); validateExecution(execution);
    const directory = join(this.dataDir, 'internal-parent-native-v1'); mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${hash(tuple(turn))}.json`);
    withFileLockSync(path, () => {
      const previous = this.nativeAcceptance(turn);
      if (previous) {
        if (!sameExecution(previous, execution)) throw new Error('native acceptance proof is immutable for an exact turn attempt');
        return;
      }
      atomicWriteFileSync(path, JSON.stringify({ turn, execution }), { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  }
  nativeAcceptance(turn: InternalWaitTurn): InternalWaitExecution | undefined {
    validateKey(turn); const path = join(this.dataDir, 'internal-parent-native-v1', `${hash(tuple(turn))}.json`);
    if (!existsSync(path)) return undefined;
    const record = JSON.parse(readFileSync(path, 'utf8')) as { turn: InternalWaitTurn; execution: InternalWaitExecution };
    if (JSON.stringify(tuple(record.turn)) !== JSON.stringify(tuple(turn)) || !record.execution) throw new Error('native acceptance identity mismatch');
    validateExecution(record.execution);
    return record.execution;
  }
  recordNativeTerminal(turn:InternalWaitTurn,execution:InternalWaitExecution):void {
    validateKey(turn);validateExecution(execution);
    const accepted=this.nativeAcceptance(turn);
    if(!accepted||!sameExecution(accepted,execution))throw new Error('native terminal lacks exact acceptance');
    const directory=join(this.dataDir,'internal-parent-native-terminal-v1');mkdirSync(directory,{recursive:true,mode:0o700});
    const path=join(directory,`${hash(tuple(turn))}.json`);
    withFileLockSync(path,()=>{
      if(existsSync(path)){if(!this.nativeTerminal(turn,execution))throw new Error('native terminal proof conflict');return;}
      atomicWriteFileSync(path,JSON.stringify({turn,execution,observedAt:Date.now()}),{mode:0o600,durable:true,followTargetSymlink:false});
    });
  }
  nativeTerminal(turn:InternalWaitTurn,execution:InternalWaitExecution):boolean {
    validateKey(turn);validateExecution(execution);
    const path=join(this.dataDir,'internal-parent-native-terminal-v1',`${hash(tuple(turn))}.json`);
    if(!existsSync(path))return false;
    const proof=JSON.parse(readFileSync(path,'utf8')) as {turn:InternalWaitTurn;execution:InternalWaitExecution};
    if(JSON.stringify(tuple(proof.turn))!==JSON.stringify(tuple(turn))||!sameExecution(proof.execution,execution))throw new Error('native terminal identity mismatch');
    return true;
  }
  prepare(request: InternalWaitRequest, now = Date.now()): InternalParentWaitRecord {
    validateRequest(request);
    return this.withOwnership(request,document=>{
      const existing=this.read(request.turn);
      if(existing)return this.materialize(request,now);
      const key=dutyKey(request.origin),head=document.heads[key],current=head&&this.read(head.request.turn);
      if(!head||request.planRevision>=(current?.planRevision??head.request.planRevision))document.heads[key]={request:structuredClone(request),preparedAt:now};
      // Commit transfer before recording stopping: a crash can reconstruct the
      // new owner, but cannot let an older revision acquire another wake.
      this.writeOwnership(request,document);
      return this.materialize(request,now);
    });
  }
  confirmTerminal(key: InternalWaitTurn, execution: InternalWaitExecution, now = Date.now()): InternalParentWaitRecord {
    return this.mutate(key, previous => {
      if (!previous || !sameExecution(previous.execution, execution)) throw new Error('internal park terminal mismatch');
      if (previous.phase !== 'stopping') return previous;
      return { ...previous, reconciliation: undefined, terminalAt: now, updatedAt: now, phase: previous.wake ? 'wake_pending' : 'waiting' };
    });
  }
  abortBeforeStop(key: InternalWaitTurn, reason: string, now = Date.now()): void {
    this.mutate(key, previous => {
      if (!previous) throw new Error('unknown internal wait');
      if (previous.phase !== 'stopping') throw new Error('cannot abort confirmed park');
      return { ...previous, phase: 'aborted', stopFailure: reason, updatedAt: now };
    });
  }
  queueWake(key: InternalWaitTurn, intentId: string, now = Date.now()): InternalParentWaitRecord {
    if(!intentId)throw new Error('missing wake intent');
    const record=this.read(key);if(!record)throw new Error('parent is not parked');
    return this.withOwnership(record,document=>{
      const head=document.heads[dutyKey(record.origin)];
      if(head&&JSON.stringify(tuple(head.request.turn))!==JSON.stringify(tuple(key)))return record;
      return this.mutate(key,previous=>{
        if(!previous||previous.phase==='aborted')throw new Error('parent is not parked');
        if(previous.phase==='delivered'||previous.phase==='cancelled_waiting_delivery')return previous;
        if(previous.wake){if(previous.wake.intentId!==intentId)throw new Error('wake intent conflict');return previous;}
        return {...previous,updatedAt:now,phase:previous.phase==='stopping'?'stopping':'wake_pending',
          wake:{intentId,stableTurnId:wakeTurnId(previous,intentId)}};
      });
    });
  }
  canAttemptWake(key:InternalWaitTurn):boolean {
    const record=this.read(key);if(!record?.wake||record.phase!=='wake_pending')return false;
    return this.withOwnership(record,document=>{
      const head=document.heads[dutyKey(record.origin)];
      if(head&&JSON.stringify(tuple(head.request.turn))!==JSON.stringify(tuple(key)))return false;
      const prior=document.claims[hash(record.wake!.intentId)];
      if(prior&&prior.phase!=='refused'){
        this.markReconciliation(key,'wake','parent_review_intent_owned_by_previous_wait');return false;
      }
      return true;
    });
  }
  claimWake(key: InternalWaitTurn, stableTurnId: string, now = Date.now(), dispatch?: InternalWakeDispatch): boolean {
    if (dispatch && (!dispatch.sessionId || !dispatch.bootId || !Number.isSafeInteger(dispatch.workerGeneration) || dispatch.workerGeneration < 1
      || !Number.isSafeInteger(dispatch.dispatchAttempt) || dispatch.dispatchAttempt < 1)) throw new Error('invalid wake dispatch proof');
    const record=this.read(key);if(!record)throw new Error('wake identity mismatch');
    return this.withOwnership(record,document=>{
      const head=document.heads[dutyKey(record.origin)];
      if(head&&JSON.stringify(tuple(head.request.turn))!==JSON.stringify(tuple(key)))return false;
      const current=this.read(key)!;
      if(current.wake?.stableTurnId!==stableTurnId)throw new Error('wake identity mismatch');
      if(current.phase!=='wake_pending')return false;
      const id=hash(current.wake.intentId),prior=document.claims[id];
      if(prior){
        // Only an independently recorded positive refusal can be reclaimed.
        // An unknown or accepted execution owns the intent across every wait.
        if(prior.phase!=='refused'){this.markReconciliation(key,'wake','parent_review_intent_owned_by_previous_wait');return false;}
      }
      document.claims[id]={turn:structuredClone(key),stableTurnId,intentId:current.wake.intentId,phase:'claimed',claimedAt:now,...(dispatch?{dispatch:structuredClone(dispatch)}:{})};
      this.writeOwnership(record,document);
      this.mutate(key,previous=>{
        if(!previous||previous.phase!=='wake_pending'||previous.wake?.stableTurnId!==stableTurnId)throw new Error('wake claim changed');
        return {...previous,phase:'issuing',reconciliation:undefined,updatedAt:now,wake:{...previous.wake,issuedAt:now,...(dispatch?{dispatch:structuredClone(dispatch)}:{})}};
      });return true;
    });
  }
  settleWake(key: InternalWaitTurn, stableTurnId: string, outcome: 'accepted' | 'refused' | 'unknown', now = Date.now()): void {
    const record=this.read(key);if(!record)throw new Error('wake identity mismatch');
    this.withOwnership(record,document=>{
      const current=this.read(key);if(!current||current.wake?.stableTurnId!==stableTurnId)throw new Error('wake identity mismatch');
      if(current.phase!=='issuing'||outcome==='unknown')return;
      const id=hash(current.wake.intentId),prior=document.claims[id];
      if(!prior||JSON.stringify(tuple(prior.turn))!==JSON.stringify(tuple(key))||prior.stableTurnId!==stableTurnId)throw new Error('wake settlement owner mismatch');
      document.claims[id]={...prior,phase:outcome==='accepted'?'accepted':'refused',...(outcome==='accepted'?{acceptedAt:now}:{})};
      this.writeOwnership(record,document);
      this.mutate(key,previous=>{
        if(!previous||previous.phase!=='issuing'||previous.wake?.stableTurnId!==stableTurnId)throw new Error('wake settlement changed');
        return {...previous,reconciliation:undefined,phase:outcome==='accepted'?'resumed':'wake_pending',updatedAt:now,
          wake:outcome==='accepted'?{...previous.wake,acceptedAt:now}:{intentId:previous.wake.intentId,stableTurnId}};
      });
    });
  }
  /** Called only for an authenticated native input receipt. Cold attachment may
   * allocate another session: freeze that actual destination, never guess it. */
  recordWakeAcceptance(key: InternalWaitTurn, stableTurnId: string,
    execution: { sessionId: string; dispatchAttempt?: number; workerGeneration: number }, now = Date.now()): void {
    if (typeof execution.sessionId !== 'string' || !execution.sessionId || !Number.isSafeInteger(execution.workerGeneration) || execution.workerGeneration < 1
      || execution.dispatchAttempt !== undefined && (!Number.isSafeInteger(execution.dispatchAttempt) || execution.dispatchAttempt < 1)) throw new Error('invalid wake execution');
    const record=this.read(key);if(!record)throw new Error('wake acceptance without issuance');
    this.withOwnership(record,document=>{
    const previous=this.read(key);
      if (!previous || previous.wake?.stableTurnId !== stableTurnId || !['issuing', 'resumed'].includes(previous.phase)) throw new Error('wake acceptance without issuance');
      if(previous.wake.dispatch && (previous.wake.dispatch.sessionId!==execution.sessionId || previous.wake.dispatch.workerGeneration!==execution.workerGeneration
        || previous.wake.dispatch.dispatchAttempt!==execution.dispatchAttempt))throw new Error('wake acceptance dispatch mismatch');
      if (previous.wake.execution && JSON.stringify(previous.wake.execution) !== JSON.stringify(execution)) throw new Error('conflicting wake execution');
      if (previous.wake.execution && previous.phase === 'resumed') return;
      const id=hash(previous.wake.intentId),prior=document.claims[id];
      if(!prior||JSON.stringify(tuple(prior.turn))!==JSON.stringify(tuple(key))||prior.stableTurnId!==stableTurnId)throw new Error('wake acceptance owner mismatch');
      document.claims[id]={...prior,phase:'accepted',acceptedAt:now,execution:structuredClone(execution)};
      this.writeOwnership(record,document);
      this.mutate(key,current=>{
        if(!current||!['issuing','resumed'].includes(current.phase)||current.wake?.stableTurnId!==stableTurnId)throw new Error('wake acceptance changed');
        return {...current,reconciliation:undefined,phase:'resumed',updatedAt:now,wake:{...current.wake,acceptedAt:now,execution:structuredClone(execution)}};
      });
    });
  }
  /** Only after this exact resumed executor's authenticated plan command commits.
   * Runtime-first ordering fails closed after a crash; external edits never call
   * this method and cannot silently renew the stale continuation's authority. */
  advanceContinuationRevision(key: InternalWaitTurn, stableTurnId: string,
    executor: { sessionId: string; workerGeneration: number }, expectedRevision: number, nextRevision: number): void {
    if (!Number.isSafeInteger(expectedRevision) || nextRevision !== expectedRevision + 1) throw new Error('invalid continuation revision');
    this.mutate(key, previous => {
      if (!previous || previous.phase !== 'resumed' || previous.wake?.stableTurnId !== stableTurnId
        || previous.wake.execution?.sessionId !== executor.sessionId || previous.wake.execution.workerGeneration !== executor.workerGeneration
        || previous.planRevision !== expectedRevision) throw new Error('stale continuation revision');
      return { ...previous, planRevision: nextRevision, updatedAt: Date.now() };
    });
  }
  claimStopAttempt(key:InternalWaitTurn,now=Date.now()):boolean {
    let claimed=false;
    this.mutate(key,previous=>{
      if(!previous)throw new Error('missing stop wait');
      if(previous.phase!=='stopping'||(previous.nextStopAttemptAt??0)>now)return previous;
      claimed=true;const attempts=(previous.stopAttempts??0)+1;
      return {...previous,stopAttempts:attempts,nextStopAttemptAt:now+Math.min(300_000,30_000*2**Math.min(attempts-1,4)),updatedAt:now};
    });return claimed;
  }
  markReconciliation(key: InternalWaitTurn, stage: 'stop'|'wake', reason: string, now=Date.now()): void {
    this.mutate(key, previous=>{
      if (!previous)throw new Error('missing reconciliation wait');
      if(stage==='stop'?previous.phase!=='stopping':!['issuing','wake_pending'].includes(previous.phase))return previous;
      if(previous.reconciliation?.stage===stage && previous.reconciliation.reason===reason)return previous;
      return {...previous,reconciliation:{stage,reason,observedAt:now},updatedAt:now};
    });
  }
  /** Cancellation ends execution waiting, not the obligation to acknowledge it
   * in the original conversation. Target comes only from the current host turn. */
  markCancelled(key: InternalWaitTurn, cancellation?: { turn: InternalWaitTurn; workerGeneration: number }, now = Date.now()): void {
    if (cancellation) {
      validateKey(cancellation.turn);
      if (cancellation.turn.larkAppId !== key.larkAppId || !Number.isSafeInteger(cancellation.workerGeneration) || cancellation.workerGeneration < 1) throw new Error('invalid cancellation executor');
    }
    this.mutate(key, previous => {
      if (!previous) throw new Error('missing cancelled parent');
      if (previous.phase === 'delivered' || previous.phase === 'aborted') return previous;
      if (previous.phase === 'cancelled_waiting_delivery' && !cancellation) return previous;
      return { ...previous, phase: 'cancelled_waiting_delivery', updatedAt: now,
        ...(cancellation ? { cancellation: { ...structuredClone(cancellation), requestedAt: now } } : {}) };
    });
  }
  markDelivered(key: InternalWaitTurn, receipt: { chatId: string; rootMessageId?: string; messageId: string }, now = Date.now()): void {
    this.mutate(key, previous => {
      if (!previous || receipt.chatId !== previous.origin.chatId || receipt.rootMessageId !== previous.origin.rootMessageId || !receipt.messageId) throw new Error('original delivery receipt mismatch');
      if (previous.delivery && previous.delivery.messageId !== receipt.messageId) throw new Error('conflicting delivery receipt');
      if (previous.phase === 'delivered' && previous.delivery) return previous;
      return { ...previous, phase: 'delivered', updatedAt: now, delivery: { messageId: receipt.messageId, deliveredAt: now } };
    });
  }
  isAcceptedWake(key: InternalWaitTurn, workerGeneration?: number,
    onCorrupt: (path: string, error: unknown) => void = path => console.warn('[internal-parent] corrupt wait retained', path)): boolean {
    if (!/^trg_runas_internal_[a-f0-9]{64}$/.test(key.turnId) || key.dispatchAttempt === undefined) return false;
    const accepted = (record: InternalParentWaitRecord) => record.turn.larkAppId === key.larkAppId
      && record.phase === 'resumed' && record.wake?.stableTurnId === key.turnId && !!record.wake.acceptedAt
      && record.wake.execution?.sessionId === key.sessionId && record.wake.execution.dispatchAttempt === key.dispatchAttempt
      && (workerGeneration === undefined || workerGeneration === record.wake.execution.workerGeneration);
    const matches = this.listActive(onCorrupt, true).filter(accepted);
    if (matches.length !== 1) return false;
    // The projection can be cancelled or replaced between the scan and the
    // ownership read. Revalidate the full live record under the ownership lookup.
    try {
      const owner = this.currentOwner(matches[0]);
      return !!owner && JSON.stringify(tuple(owner.turn)) === JSON.stringify(tuple(matches[0].turn)) && accepted(owner);
    } catch (error) {
      onCorrupt(this.ownershipPath(matches[0]), error);
      return false;
    }
  }
  ownsDelivery(key: InternalWaitTurn): boolean {
    const row = this.read(key); return !!row && row.phase !== 'aborted' && row.phase !== 'delivered';
  }
  /** Keep recent receipts available for direct inspection. A rejected park
   * can still own inherited delivery; the archive remains addressable by turn. */
  compactTerminals(now = Date.now(), onError: (path: string, error: unknown) => void = () => {}, appId?: string): number {
    return compactInternalRecords(this.directory, (id, json) => {
      const key = JSON.parse(json).turn as InternalWaitTurn;
      const row = this.decode(json, key);
      if (hash(tuple(key)) !== id) throw new Error('internal wait path mismatch');
      if (appId && key.larkAppId !== appId) return;
      if (!Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0 || now - row.updatedAt < 7 * 86400_000) return;
      if (row.phase === 'delivered' && row.delivery?.messageId && row.delivery.deliveredAt === row.updatedAt
        || row.phase === 'aborted' && row.stopFailure) return json;
    }, onError);
  }
  list(onCorrupt?: (path: string, error: unknown) => void): InternalParentWaitRecord[] {
    const result = this.listHot(onCorrupt);
    const seen = new Set(result.map(row => hash(tuple(row.turn))));
    visitTerminalReceipts(this.directory, (id, read) => {
      if (seen.has(id)) return;
      try {
        const json = read(), row = this.decode(json, JSON.parse(json).turn);
        if (id !== hash(tuple(row.turn)) || !['delivered', 'aborted'].includes(row.phase)) throw new Error('invalid wait receipt');
        result.push(row);
      } catch (error) { if (onCorrupt) onCorrupt(join(this.directory, id), error); else throw error; }
    });
    return result;
  }
  listHot(onCorrupt?: (path: string, error: unknown) => void): InternalParentWaitRecord[] {
    if (!existsSync(this.directory)) return [];
    const result: InternalParentWaitRecord[] = [];
    for (const name of readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      const path = join(this.directory, name);
      try {
        const json = readHotRecord(path);
        if (json === undefined) continue;
        const raw = JSON.parse(json) as InternalParentWaitRecord;
        const record = this.read(raw.turn);
        if (!record || `${hash(tuple(record.turn))}.json` !== name) throw new Error('internal wait path mismatch');
        result.push(record);
      } catch (error) { if (onCorrupt) onCorrupt(path, error); else throw error; }
    }
    return result;
  }
  // Atomic file publication changes the directory's metadata across processes.
  // Safety-critical predicates cannot rely on a five-minute watchdog. Capture
  // the stamp before scanning so a concurrent publication forces another pass.
  // A publication right after the scan can land in the same timestamp step and
  // leave the stamp unchanged, so a stamp that recent proves nothing: return
  // undefined, and strong reads keep scanning until the directory has settled.
  // A stamp further in the future (the clock was set back) is safe to compare:
  // the next publication is stamped with the current, different time.
  private directoryRevision(): string | undefined {
    const now = Date.now();
    try {
      const stat = statSync(this.directory, {bigint:true});
      const changedAt = Number((stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs) / 1_000_000n);
      if (Math.abs(now - changedAt) < (changedAt % 1_000 ? STAMP_SETTLE_MS : WHOLE_SECOND_STAMP_SETTLE_MS)) return undefined;
      return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return 'absent'; }
  }
  listActive(onCorrupt?:(path:string,error:unknown)=>void, strong=false):InternalParentWaitRecord[]{
    return listInternalActiveRecords({directory:this.directory,strong,revision:()=>this.directoryRevision(),scan:()=>this.listHot(onCorrupt),read:key=>this.read(JSON.parse(key)),
      key:r=>JSON.stringify(r.turn),active:r=>!['delivered','aborted'].includes(r.phase),onError:onCorrupt});
  }
  sessionWaiting(larkAppId: string, sessionId: string): boolean {
    return this.listActive(undefined, true).some(r => r.turn.larkAppId === larkAppId && r.turn.sessionId === sessionId
      && ['stopping', 'waiting', 'wake_pending', 'issuing'].includes(r.phase) && this.isCurrentWakeOwner(r.turn));
  }
  /** For unattended background work (title polling, keep-alives): hold off while
   * the records cannot be read, instead of throwing out of a daemon timer. */
  sessionMayBeWaiting(larkAppId: string, sessionId: string): boolean {
    try { return this.sessionWaiting(larkAppId, sessionId); } catch { return true; }
  }
}

export interface InternalParentWaitHost {
  /** Must target the frozen native tuple. Return confirmed ONLY after that
   * executor's native terminal, not IPC send success / Ctrl-C write / tool JSON.
   * The park IPC handler must not release the model's pending tool response
   * before this call completes; otherwise the next model request can race stop. */
  interruptExactTurn(record: InternalParentWaitRecord): Promise<'confirmed' | 'refused' | 'unknown'>;
  /** Restart proof: do not infer stopped merely because the worker disappeared. */
  probeTerminal(record: InternalParentWaitRecord): Promise<'confirmed' | 'running' | 'unknown'>;
  sessionState(record: InternalParentWaitRecord): 'idle' | 'busy' | 'starting' | 'gone';
  /** Reuse triggerSessionTurn with queueAfterActiveTurn. Call beforeDispatch at
   * the actual write-ahead edge; false means NO submission (busy/CAS loser).
   * Stable turn identity must be passed into the worker's accepted-input ledger. */
  dispatchWake(record: InternalParentWaitRecord, controls: { stableTurnId: string; queueAfterActiveTurn: true; beforeDispatch(dispatch?: InternalWakeDispatch): boolean }): Promise<'accepted' | 'refused' | 'unknown'>;
  probeWake(record: InternalParentWaitRecord): Promise<'accepted' | 'refused' | 'unknown'>;
}
/** No timer/model loop. Daemon calls tick from protocol joins, native terminal,
 * session-idle edges and its low-frequency recovery scan. All normal progress
 * events remain in the task runtime and never call dispatchWake. */
export class InternalParentWaitCoordinator {
  constructor(readonly store: InternalParentWaitStore, private readonly host: InternalParentWaitHost) {}
  async park(request: InternalWaitRequest): Promise<'waiting' | 'stopping' | 'refused'> {
    const record = this.store.prepare(request);
    if (record.phase === 'aborted') return 'refused';
    if (record.phase !== 'stopping') return 'waiting';
    if(!this.store.claimStopAttempt(record.turn))return 'stopping';
    const outcome = await this.host.interruptExactTurn(record);
    if (outcome === 'confirmed') { this.store.confirmTerminal(record.turn, record.execution); return 'waiting'; }
    if (outcome === 'refused') { this.store.abortBeforeStop(record.turn, 'native stop definitively refused'); return 'refused'; }
    return 'stopping';
  }
  async tick(key: InternalWaitTurn): Promise<void> {
    let record = this.store.read(key);
    if(record){this.store.currentOwner(record);record=this.store.read(key);}
    if (!record || record.phase === 'delivered' || record.phase === 'aborted' || record.phase === 'resumed' || record.phase === 'cancelled_waiting_delivery') return;
    if(record.phase!=='issuing'&&!this.store.isCurrentWakeOwner(key))return;
    if (record.phase === 'stopping') {
      const status=await this.host.probeTerminal(record);
      if(status==='running') {
        if(!this.store.claimStopAttempt(key))return;
        const stopped=await this.host.interruptExactTurn(record);
        if(stopped!=='confirmed') {this.store.markReconciliation(key,'stop',stopped==='refused'?'exact_native_stop_refused':'native_terminal_unproven');return;}
      } else if(status!=='confirmed') {this.store.markReconciliation(key,'stop','native_terminal_unproven');return;}
      record = this.store.confirmTerminal(key, record.execution);
    }
    if (record.phase === 'issuing') {
      const status = await this.host.probeWake(record);
      this.store.settleWake(key, record.wake!.stableTurnId, status);
      if(status==='unknown'&&!this.store.read(key)?.reconciliation)this.store.markReconciliation(key,'wake','native_input_acceptance_unproven');
      return;
    }
    if (record.phase !== 'wake_pending' || this.host.sessionState(record) === 'busy' || this.host.sessionState(record) === 'starting') return;
    if(!this.store.canAttemptWake(key))return;
    const stableTurnId = record.wake!.stableTurnId;
    let claimed = false;
    const outcome = await this.host.dispatchWake(record, { stableTurnId, queueAfterActiveTurn: true, beforeDispatch: dispatch => {
      if (this.host.sessionState(record!) === 'busy' || this.host.sessionState(record!) === 'starting') return false;
      claimed = this.store.claimWake(key, stableTurnId, Date.now(), dispatch); return claimed;
    } });
    if (claimed) this.store.settleWake(key, stableTurnId, outcome);
  }
  async recover(): Promise<Array<{ turn?: InternalWaitTurn; recordPath?: string; error: string }>> {
    const errors: Array<{ turn?: InternalWaitTurn; recordPath?: string; error: string }> = [];
    const records = this.store.listActive((recordPath, error) => errors.push({ recordPath, error: error instanceof Error ? error.message : String(error) }), true);
    for (const record of records) {
      try { await this.tick(record.turn); }
      catch (error) { errors.push({ turn: record.turn, error: error instanceof Error ? error.message : String(error) }); }
    }
    return errors;
  }
}
