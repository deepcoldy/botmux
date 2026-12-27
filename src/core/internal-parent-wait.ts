import { compactInternalRecords, terminalReceipt, visitTerminalReceipts } from '../services/internal-task-terminal-records.js';
import {listInternalActiveRecords,updateInternalActiveRecord} from '../services/internal-task-active-records.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_STOP_BACKOFF_MS = 300_000;
const HEX64_RE = /^[a-f0-9]{64}$/;
const VALID_PHASES = new Set<InternalParentWaitRecord['phase']>([
  'stopping', 'waiting', 'wake_pending', 'issuing', 'resumed', 'delivered', 'aborted', 'cancelled_waiting_delivery',
]);
const VALID_CLAIM_PHASES = new Set<'claimed' | 'accepted' | 'refused'>(['claimed', 'accepted', 'refused']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateTimestamp(now: number): void {
  if (!isValidTimestamp(now)) throw new Error('invalid internal wait timestamp');
}

function readBoundedRegularFile(filePath: string, maxBytes = MAX_RECORD_BYTES): string | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('refusing symbolic link internal wait record');
  if (!stat.isFile()) throw new Error('refusing non-regular internal wait record');
  if (stat.size > maxBytes) throw new Error('internal wait record exceeds size limit');
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new Error('refusing symbolic link internal wait record');
    throw error;
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) throw new Error('refusing non-regular internal wait record');
    if (fdStat.size > maxBytes) throw new Error('internal wait record exceeds size limit');
    const content = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error('internal wait record exceeds size limit');
    return content;
  } finally {
    closeSync(fd);
  }
}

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

function isValidWakeDispatch(value: unknown): value is InternalWakeDispatch {
  return isPlainObject(value)
    && isNonEmptyString(value.sessionId)
    && isNonEmptyString(value.bootId)
    && typeof value.workerGeneration === 'number' && Number.isSafeInteger(value.workerGeneration) && value.workerGeneration >= 1
    && typeof value.dispatchAttempt === 'number' && Number.isSafeInteger(value.dispatchAttempt) && value.dispatchAttempt >= 1;
}
function normalizeWakeDispatch(dispatch: InternalWakeDispatch): InternalWakeDispatch {
  return {
    sessionId: dispatch.sessionId,
    workerGeneration: dispatch.workerGeneration,
    dispatchAttempt: dispatch.dispatchAttempt,
    bootId: dispatch.bootId,
  };
}
function isValidWakeExecution(value: unknown): value is NonNullable<NonNullable<InternalParentWaitRecord['wake']>['execution']> {
  return isPlainObject(value)
    && isNonEmptyString(value.sessionId)
    && typeof value.workerGeneration === 'number' && Number.isSafeInteger(value.workerGeneration) && value.workerGeneration >= 1
    && (value.dispatchAttempt === undefined
      || (typeof value.dispatchAttempt === 'number' && Number.isSafeInteger(value.dispatchAttempt) && value.dispatchAttempt >= 1));
}
function normalizeWakeExecution(
  execution: NonNullable<NonNullable<InternalParentWaitRecord['wake']>['execution']>,
): NonNullable<NonNullable<InternalParentWaitRecord['wake']>['execution']> {
  return {
    sessionId: execution.sessionId,
    workerGeneration: execution.workerGeneration,
    ...(execution.dispatchAttempt !== undefined ? { dispatchAttempt: execution.dispatchAttempt } : {}),
  };
}
function dispatchMatchesExecution(
  dispatch: InternalWakeDispatch,
  execution: NonNullable<NonNullable<InternalParentWaitRecord['wake']>['execution']>,
): boolean {
  return dispatch.sessionId === execution.sessionId
    && dispatch.workerGeneration === execution.workerGeneration
    && dispatch.dispatchAttempt === execution.dispatchAttempt;
}
function isValidWakeRecord(record: InternalWaitRequest, value: unknown): value is NonNullable<InternalParentWaitRecord['wake']> {
  if (!isPlainObject(value)) return false;
  if (!isNonEmptyString(value.intentId) || !isNonEmptyString(value.stableTurnId)) return false;
  if (value.stableTurnId !== wakeTurnId(record, value.intentId)) return false;
  if (value.issuedAt !== undefined && !isValidTimestamp(value.issuedAt)) return false;
  if (value.acceptedAt !== undefined && !isValidTimestamp(value.acceptedAt)) return false;
  if (value.dispatch !== undefined && !isValidWakeDispatch(value.dispatch)) return false;
  if (value.execution !== undefined && !isValidWakeExecution(value.execution)) return false;
  if (value.dispatch !== undefined && value.execution !== undefined && !dispatchMatchesExecution(value.dispatch, value.execution)) return false;
  return true;
}

/** A resumed projection alone cannot prove that this executor owns delivery.
 * The original plan revision may have advanced after an accepted continuation. */
function verifyResumedOwner(row: InternalParentWaitRecord, head: ParentOwnership['heads'][string],
  document: ParentOwnership, claim: ParentOwnership['claims'][string] | undefined): void {
  const wake = row.wake;
  if (row.phase !== 'resumed') return;
  if (!wake) throw new Error('inconsistent internal wake ownership');
  const request = head.request;
  const dispatch = wake.dispatch;
  if (row.parentTaskId !== document.parentTaskId || request.parentTaskId !== row.parentTaskId
    || row.turn.larkAppId !== document.appId || dutyKey(request.origin) !== dutyKey(row.origin)
    || !sameExecution(request.execution, row.execution) || head.preparedAt !== row.preparedAt
    || !Number.isSafeInteger(request.planRevision) || request.planRevision < 1 || request.planRevision > row.planRevision
    || !claim || claim !== document.claims[hash(wake.intentId)] || claim.phase !== 'accepted'
    || !isNonEmptyString(wake.intentId) || claim.intentId !== wake.intentId || claim.stableTurnId !== wake.stableTurnId
    || wake.stableTurnId !== wakeTurnId(row, wake.intentId) || !isValidTimestamp(wake.acceptedAt) || claim.acceptedAt !== wake.acceptedAt
    || claim.claimedAt !== wake.issuedAt || !isDeepStrictEqual(claim.execution, wake.execution)
    || !isDeepStrictEqual(claim.dispatch, dispatch)
    || (wake.execution && dispatch && !dispatchMatchesExecution(dispatch, wake.execution))) {
    throw new Error('inconsistent internal wake ownership');
  }
}
function sameExecution(a: InternalWaitExecution, b: InternalWaitExecution): boolean {
  return a.workerGeneration === b.workerGeneration && a.nativeSessionId === b.nativeSessionId && a.nativeTurnId === b.nativeTurnId && a.runtimeBindingId === b.runtimeBindingId;
}
function validateKey(key: InternalWaitTurn): void {
  if (!isPlainObject(key)
    || ![key.larkAppId, key.sessionId, key.turnId].every(x => typeof x === 'string' && x.trim())
    || (key.dispatchAttempt !== undefined && (!Number.isSafeInteger(key.dispatchAttempt) || key.dispatchAttempt < 1))) throw new Error('invalid internal wait turn');
}
function validateExecution(execution: InternalWaitExecution): void {
  if (!isPlainObject(execution)
    || ![execution.nativeSessionId, execution.nativeTurnId, execution.runtimeBindingId].every(x => typeof x === 'string' && x.trim())
    || !Number.isSafeInteger(execution.workerGeneration) || execution.workerGeneration < 0) throw new Error('invalid native acceptance execution');
}
function validateRequest(request: InternalWaitRequest): void {
  if (!isPlainObject(request) || !isPlainObject(request.origin) || !isPlainObject(request.execution)) throw new Error('invalid internal wait authority');
  validateKey(request.turn);
  if ((request.origin.rootMessageId !== undefined && typeof request.origin.rootMessageId !== 'string')
    || ![request.parentTaskId, request.origin.chatId, request.origin.sourceMessageId, request.origin.requesterOpenId, request.origin.authContextRef,
    request.execution.nativeSessionId, request.execution.nativeTurnId, request.execution.runtimeBindingId].every(x => typeof x === 'string' && x.trim())
    || !Number.isSafeInteger(request.planRevision) || request.planRevision < 1 || !Number.isSafeInteger(request.execution.workerGeneration) || request.execution.workerGeneration < 0) throw new Error('invalid internal wait authority');
}
/** One fsynced record owns both deferred delivery and the exact stopped executor.
 * No `final` receipt is fabricated. The original obligation lasts until an actual
 * provider delivery receipt is recorded, including after a wake was accepted. */
export class InternalParentWaitStore {
  private readonly directory: string;
  private hotScanPreloaded?: { expectedName: string; rawJson: string };
  constructor(readonly dataDir: string) { this.directory = join(dataDir, 'internal-parent-wait-v1'); }
  private path(key: InternalWaitTurn): string { validateKey(key); return join(this.directory, `${hash(tuple(key))}.json`); }
  read(key: InternalWaitTurn): InternalParentWaitRecord | undefined {
    const path = this.path(key);
    if (this.hotScanPreloaded && `${hash(tuple(key))}.json` === this.hotScanPreloaded.expectedName) {
      const preloaded = this.hotScanPreloaded.rawJson;
      this.hotScanPreloaded = undefined;
      return this.decode(preloaded, key);
    }
    const hot = readBoundedRegularFile(path);
    if (hot !== undefined) return this.decode(hot, key);
    const receipt = terminalReceipt(this.directory, hash(tuple(key)));
    if (receipt === undefined) return undefined;
    const record = this.decode(receipt, key);
    if (!['delivered', 'aborted'].includes(record.phase)) throw new Error('invalid wait receipt');
    if (record.phase === 'delivered' && !record.delivery) throw new Error('invalid wait receipt');
    return record;
  }
  private decode(raw: string, key: InternalWaitTurn): InternalParentWaitRecord {
    const record = JSON.parse(raw) as InternalParentWaitRecord;
    if (!isPlainObject(record)) throw new Error('corrupt internal parent wait; refusing reset');
    validateRequest(record);
    if (record.format !== 1
      || JSON.stringify(tuple(record.turn)) !== JSON.stringify(tuple(key))
      || !Number.isSafeInteger(record.version) || record.version < 1
      || !isValidTimestamp(record.preparedAt) || !isValidTimestamp(record.updatedAt)
      || !isNonEmptyString(record.stopRequestId)
      || !VALID_PHASES.has(record.phase)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.terminalAt !== undefined && !isValidTimestamp(record.terminalAt)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.stopAttempts !== undefined && (!Number.isSafeInteger(record.stopAttempts) || record.stopAttempts < 0)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.nextStopAttemptAt !== undefined && !isValidTimestamp(record.nextStopAttemptAt)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.stopFailure !== undefined && !isNonEmptyString(record.stopFailure)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.reconciliation !== undefined) {
      if (!isPlainObject(record.reconciliation)
        || (record.reconciliation.stage !== 'stop' && record.reconciliation.stage !== 'wake')
        || !isNonEmptyString(record.reconciliation.reason)
        || !isValidTimestamp(record.reconciliation.observedAt)) throw new Error('corrupt internal parent wait; refusing reset');
    }
    if (record.cancellation !== undefined) {
      if (!isPlainObject(record.cancellation)
        || !isPlainObject(record.cancellation.turn)
        || !isValidTimestamp(record.cancellation.requestedAt)
        || !Number.isSafeInteger(record.cancellation.workerGeneration) || record.cancellation.workerGeneration < 1) {
        throw new Error('corrupt internal parent wait; refusing reset');
      }
      validateKey(record.cancellation.turn);
      if (record.cancellation.turn.larkAppId !== record.turn.larkAppId) throw new Error('corrupt internal parent wait; refusing reset');
    }
    if (record.delivery !== undefined) {
      if (!isPlainObject(record.delivery)
        || !isNonEmptyString(record.delivery.messageId)
        || !isValidTimestamp(record.delivery.deliveredAt)) throw new Error('corrupt internal parent wait; refusing reset');
    }
    if (record.wake !== undefined && !isValidWakeRecord(record, record.wake)) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.phase === 'aborted' && !isNonEmptyString(record.stopFailure)) throw new Error('corrupt internal parent wait; refusing reset');
    if (['wake_pending', 'issuing', 'resumed'].includes(record.phase) && !record.wake) throw new Error('corrupt internal parent wait; refusing reset');
    if (record.phase === 'resumed' && !isValidTimestamp(record.wake?.acceptedAt)) throw new Error('corrupt internal parent wait; refusing reset');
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
  private parseOwnership(raw: string, record: InternalWaitRequest): ParentOwnership {
    const document = JSON.parse(raw) as ParentOwnership;
    if (!isPlainObject(document) || document.version !== 1
      || document.appId !== record.turn.larkAppId || document.parentTaskId !== record.parentTaskId
      || !isPlainObject(document.heads) || !isPlainObject(document.claims)) {
      throw new Error('invalid parent ownership');
    }
    for (const [headKey, head] of Object.entries(document.heads)) {
      if (!HEX64_RE.test(headKey) || !isPlainObject(head) || !isValidTimestamp(head.preparedAt)) {
        throw new Error('invalid parent ownership');
      }
      validateRequest(head.request);
      if (head.request.turn.larkAppId !== document.appId || head.request.parentTaskId !== document.parentTaskId
        || dutyKey(head.request.origin) !== headKey) {
        throw new Error('invalid parent ownership');
      }
    }
    for (const [claimKey, claim] of Object.entries(document.claims)) {
      if (!HEX64_RE.test(claimKey) || !isPlainObject(claim) || !isNonEmptyString(claim.stableTurnId)) {
        throw new Error('invalid parent ownership');
      }
      validateKey(claim.turn);
      if (claim.turn.larkAppId !== document.appId) throw new Error('invalid parent ownership');
      if (claim.intentId !== undefined && !isNonEmptyString(claim.intentId)) throw new Error('invalid parent ownership');
      if (claim.phase !== undefined && !VALID_CLAIM_PHASES.has(claim.phase)) throw new Error('invalid parent ownership');
      if (claim.claimedAt !== undefined && !isValidTimestamp(claim.claimedAt)) throw new Error('invalid parent ownership');
      if (claim.acceptedAt !== undefined && !isValidTimestamp(claim.acceptedAt)) throw new Error('invalid parent ownership');
      if (claim.dispatch !== undefined && !isValidWakeDispatch(claim.dispatch)) throw new Error('invalid parent ownership');
      if (claim.execution !== undefined && !isValidWakeExecution(claim.execution)) throw new Error('invalid parent ownership');
      if (claim.dispatch !== undefined && claim.execution !== undefined && !dispatchMatchesExecution(claim.dispatch, claim.execution)) {
        throw new Error('invalid parent ownership');
      }
    }
    return document;
  }
  private migrateOwnership(record: InternalWaitRequest): ParentOwnership {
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
    return withFileLockSync(path,()=>{
      const raw=readBoundedRegularFile(path);
      const document=raw!==undefined?this.parseOwnership(raw,record):this.migrateOwnership(record);
      if(raw===undefined)this.writeOwnership(record,document);
      return run(document);
    });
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
      if(!claim.phase||!VALID_CLAIM_PHASES.has(claim.phase))throw new Error('inconsistent internal wake ownership');
      const intentId=claim.intentId??current.wake?.intentId;
      if(!isNonEmptyString(intentId))throw new Error('wake claim missing intent; manual reconciliation required');
      if(claim!==document.claims[hash(intentId)]||claim.stableTurnId!==wakeTurnId(current,intentId))throw new Error('inconsistent internal wake ownership');
      if(claim.dispatch!==undefined&&!isValidWakeDispatch(claim.dispatch))throw new Error('inconsistent internal wake ownership');
      if(claim.execution!==undefined&&!isValidWakeExecution(claim.execution))throw new Error('inconsistent internal wake ownership');
      if(claim.dispatch!==undefined&&claim.execution!==undefined&&!dispatchMatchesExecution(claim.dispatch,claim.execution))throw new Error('inconsistent internal wake ownership');
      if(claim.claimedAt!==undefined&&!isValidTimestamp(claim.claimedAt))throw new Error('inconsistent internal wake ownership');
      if(claim.acceptedAt!==undefined&&!isValidTimestamp(claim.acceptedAt))throw new Error('inconsistent internal wake ownership');
      // The claim journal is independent of the reconstructible wait projection.
      // Missing/rebuilt fields NEVER turn an unknown/accepted send into refusal.
      current=this.mutate(current.turn,previous=>{
        if(!previous)throw new Error('missing parent head');
        if(['cancelled_waiting_delivery','delivered','aborted'].includes(previous.phase))return previous;
        if(claim.phase==='refused'){
          if(previous.phase!=='issuing')return previous;
          if(previous.wake?.stableTurnId!==claim.stableTurnId)throw new Error('inconsistent internal wake ownership');
          return {...previous,phase:'wake_pending',reconciliation:undefined,wake:{intentId,stableTurnId:claim.stableTurnId}};
        }
        if(previous.phase==='resumed')return previous;
        const accepted=claim.phase==='accepted';
        if(!accepted&&previous.phase==='issuing')return previous;
        return {...previous,phase:accepted?'resumed':'issuing',wake:{intentId,stableTurnId:claim.stableTurnId,
          issuedAt:claim.claimedAt??head.preparedAt,...(claim.dispatch?{dispatch:normalizeWakeDispatch(claim.dispatch)}:{}),
          ...(accepted?{acceptedAt:claim.acceptedAt??head.preparedAt,...(claim.execution?{execution:normalizeWakeExecution(claim.execution)}:{})}:{})}};
      });return current;
    });
  }
  isCurrentWakeOwner(key:InternalWaitTurn):boolean {
    const record=this.read(key);if(!record)return false;
    const head=this.currentOwner(record);return !!head&&JSON.stringify(tuple(head.turn))===JSON.stringify(tuple(key));
  }
  private materialize(request:InternalWaitRequest,now:number):InternalParentWaitRecord {
    validateTimestamp(now);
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
    const raw = readBoundedRegularFile(path);
    if (raw === undefined) return undefined;
    const record = JSON.parse(raw) as { turn: InternalWaitTurn; execution: InternalWaitExecution };
    if (!isPlainObject(record) || !isPlainObject(record.turn)
      || JSON.stringify(tuple(record.turn)) !== JSON.stringify(tuple(turn)) || !record.execution) throw new Error('native acceptance identity mismatch');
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
      const existing=readBoundedRegularFile(path);
      if(existing!==undefined){if(!this.nativeTerminal(turn,execution))throw new Error('native terminal proof conflict');return;}
      atomicWriteFileSync(path,JSON.stringify({turn,execution,observedAt:Date.now()}),{mode:0o600,durable:true,followTargetSymlink:false});
    });
  }
  nativeTerminal(turn:InternalWaitTurn,execution:InternalWaitExecution):boolean {
    validateKey(turn);validateExecution(execution);
    const path=join(this.dataDir,'internal-parent-native-terminal-v1',`${hash(tuple(turn))}.json`);
    const raw=readBoundedRegularFile(path);
    if(raw===undefined)return false;
    const proof=JSON.parse(raw) as {turn:InternalWaitTurn;execution:InternalWaitExecution};
    if(!isPlainObject(proof)||!isPlainObject(proof.turn)||!isPlainObject(proof.execution)
      ||JSON.stringify(tuple(proof.turn))!==JSON.stringify(tuple(turn))||!sameExecution(proof.execution,execution))throw new Error('native terminal identity mismatch');
    return true;
  }
  prepare(request: InternalWaitRequest, now = Date.now()): InternalParentWaitRecord {
    validateTimestamp(now);
    validateRequest(request);
    return this.withOwnership(request,document=>{
      const existing=this.read(request.turn);
      if(existing)return this.materialize(request,now);
      const key=dutyKey(request.origin),head=document.heads[key],current=head&&this.read(head.request.turn);
      const effectiveRevision=head?Math.max(head.request.planRevision,current?.planRevision??0):0;
      const canPromoteHead=!head
        ||(current?.phase!=='delivered'
          &&(request.planRevision>effectiveRevision
            ||(request.planRevision===effectiveRevision&&(current?.phase==='aborted'||current?.phase==='resumed'))));
      if(canPromoteHead){
        document.heads[key]={request:structuredClone(request),preparedAt:now};
        // Commit transfer before recording stopping: a crash can reconstruct the
        // new owner, but cannot let an older revision acquire another wake.
        this.writeOwnership(request,document);
      }
      return this.materialize(request,now);
    });
  }
  confirmTerminal(key: InternalWaitTurn, execution: InternalWaitExecution, now = Date.now()): InternalParentWaitRecord {
    validateTimestamp(now);
    return this.mutate(key, previous => {
      if (!previous || !sameExecution(previous.execution, execution)) throw new Error('internal park terminal mismatch');
      if (previous.phase !== 'stopping') return previous;
      return { ...previous, reconciliation: undefined, terminalAt: now, updatedAt: now, phase: previous.wake ? 'wake_pending' : 'waiting' };
    });
  }
  abortBeforeStop(key: InternalWaitTurn, reason: string, now = Date.now()): void {
    validateTimestamp(now);
    if (!isNonEmptyString(reason)) throw new Error('invalid stop abort reason');
    this.mutate(key, previous => {
      if (!previous) throw new Error('unknown internal wait');
      if (previous.phase !== 'stopping') throw new Error('cannot abort confirmed park');
      return { ...previous, phase: 'aborted', stopFailure: reason, updatedAt: now };
    });
  }
  queueWake(key: InternalWaitTurn, intentId: string, now = Date.now()): InternalParentWaitRecord {
    validateTimestamp(now);
    if(!isNonEmptyString(intentId))throw new Error('missing wake intent');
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
      const current=this.read(key);
      if(!current?.wake||current.phase!=='wake_pending')return false;
      const prior=document.claims[hash(current.wake.intentId)];
      if(prior&&prior.phase!=='refused'){
        this.markReconciliation(key,'wake','parent_review_intent_owned_by_previous_wait');return false;
      }
      return true;
    });
  }
  claimWake(key: InternalWaitTurn, stableTurnId: string, now = Date.now(), dispatch?: InternalWakeDispatch): boolean {
    validateTimestamp(now);
    if (dispatch !== undefined && !isValidWakeDispatch(dispatch)) throw new Error('invalid wake dispatch proof');
    const normalizedDispatch = dispatch ? normalizeWakeDispatch(dispatch) : undefined;
    const record=this.read(key);if(!record)throw new Error('wake identity mismatch');
    return this.withOwnership(record,document=>{
      const head=document.heads[dutyKey(record.origin)];
      if(head&&JSON.stringify(tuple(head.request.turn))!==JSON.stringify(tuple(key)))return false;
      let claimed=false;
      this.mutate(key,previous=>{
        if(!previous||previous.wake?.stableTurnId!==stableTurnId)throw new Error('wake identity mismatch');
        if(previous.phase!=='wake_pending')return previous;
        const id=hash(previous.wake.intentId),prior=document.claims[id];
        if(prior){
          // Only an independently recorded positive refusal can be reclaimed.
          // An unknown or accepted execution owns the intent across every wait.
          if(prior.phase!=='refused'){
            if(previous.reconciliation?.stage==='wake'&&previous.reconciliation.reason==='parent_review_intent_owned_by_previous_wait')return previous;
            return {...previous,reconciliation:{stage:'wake',reason:'parent_review_intent_owned_by_previous_wait',observedAt:now},updatedAt:now};
          }
        }
        document.claims[id]={turn:structuredClone(key),stableTurnId,intentId:previous.wake.intentId,phase:'claimed',claimedAt:now,...(normalizedDispatch?{dispatch:structuredClone(normalizedDispatch)}:{})};
        this.writeOwnership(record,document);
        claimed=true;
        return {...previous,phase:'issuing',reconciliation:undefined,updatedAt:now,wake:{...previous.wake,issuedAt:now,...(normalizedDispatch?{dispatch:structuredClone(normalizedDispatch)}:{})}};
      });
      return claimed;
    });
  }
  settleWake(key: InternalWaitTurn, stableTurnId: string, outcome: 'accepted' | 'refused' | 'unknown', now = Date.now()): void {
    validateTimestamp(now);
    if (outcome !== 'accepted' && outcome !== 'refused' && outcome !== 'unknown') throw new Error('invalid wake settlement outcome');
    const record=this.read(key);if(!record)throw new Error('wake identity mismatch');
    this.withOwnership(record,document=>{
      this.mutate(key,previous=>{
        if(!previous||previous.wake?.stableTurnId!==stableTurnId)throw new Error('wake identity mismatch');
        if(['cancelled_waiting_delivery','delivered','aborted'].includes(previous.phase))return previous;
        const id=hash(previous.wake.intentId),prior=document.claims[id];
        if(previous.phase==='resumed'){
          if(outcome==='refused')throw new Error('cannot downgrade accepted wake claim to refused');
          return previous;
        }
        if(outcome==='unknown')return previous;
        if(previous.phase!=='issuing'){
          if(prior?.phase==='accepted'&&outcome==='refused')throw new Error('cannot downgrade accepted wake claim to refused');
          return previous;
        }
        if(!prior||JSON.stringify(tuple(prior.turn))!==JSON.stringify(tuple(key))||prior.stableTurnId!==stableTurnId)throw new Error('wake settlement owner mismatch');
        if(prior.phase==='accepted'){
          if(outcome==='refused')throw new Error('cannot downgrade accepted wake claim to refused');
          return {...previous,reconciliation:undefined,phase:'resumed',updatedAt:now,
            wake:{...previous.wake,acceptedAt:prior.acceptedAt??now,...(prior.execution?{execution:normalizeWakeExecution(prior.execution)}:{})}};
        }
        if(prior.phase!=='claimed')throw new Error('wake claim is not in claimed state');
        document.claims[id]={...prior,phase:outcome==='accepted'?'accepted':'refused',...(outcome==='accepted'?{acceptedAt:now}:{})};
        this.writeOwnership(record,document);
        return {...previous,reconciliation:undefined,phase:outcome==='accepted'?'resumed':'wake_pending',updatedAt:now,
          wake:outcome==='accepted'?{...previous.wake,acceptedAt:now}:{intentId:previous.wake.intentId,stableTurnId}};
      });
    });
  }
  /** Called only for an authenticated native input receipt. Cold attachment may
   * allocate another session: freeze that actual destination, never guess it. */
  recordWakeAcceptance(key: InternalWaitTurn, stableTurnId: string,
    execution: { sessionId: string; dispatchAttempt?: number; workerGeneration: number }, now = Date.now()): void {
    validateTimestamp(now);
    if (!isValidWakeExecution(execution)) throw new Error('invalid wake execution');
    const normalizedExecution = normalizeWakeExecution(execution);
    const record=this.read(key);if(!record)throw new Error('wake acceptance without issuance');
    this.withOwnership(record,document=>{
      this.mutate(key,previous=>{
        if (!previous || previous.wake?.stableTurnId !== stableTurnId || !['issuing', 'resumed'].includes(previous.phase)) throw new Error('wake acceptance without issuance');
        const id=hash(previous.wake.intentId),prior=document.claims[id];
        if(!prior||JSON.stringify(tuple(prior.turn))!==JSON.stringify(tuple(key))||prior.stableTurnId!==stableTurnId)throw new Error('wake acceptance owner mismatch');
        if(prior.phase==='refused')throw new Error('wake acceptance for refused claim');
        if(prior.phase!=='claimed'&&prior.phase!=='accepted')throw new Error('wake acceptance owner mismatch');
        const expectedDispatch=previous.wake.dispatch??prior.dispatch;
        if(expectedDispatch&&!dispatchMatchesExecution(expectedDispatch,normalizedExecution))throw new Error('wake acceptance dispatch mismatch');
        const existingExecution=previous.wake.execution??prior.execution;
        if(existingExecution&&!isDeepStrictEqual(existingExecution,normalizedExecution))throw new Error('conflicting wake execution');
        if(previous.wake.execution&&prior.phase==='accepted'&&isDeepStrictEqual(prior.execution,normalizedExecution)&&previous.phase==='resumed')return previous;
        const acceptedAt=prior.phase==='accepted'&&isValidTimestamp(prior.acceptedAt)?prior.acceptedAt:now;
        document.claims[id]={...prior,phase:'accepted',acceptedAt,execution:structuredClone(normalizedExecution)};
        this.writeOwnership(record,document);
        return {...previous,reconciliation:undefined,phase:'resumed',updatedAt:now,
          wake:{...previous.wake,acceptedAt,execution:structuredClone(normalizedExecution),
            ...(expectedDispatch&&!previous.wake.dispatch?{dispatch:normalizeWakeDispatch(expectedDispatch)}:{})}};
      });
    });
  }
  /** Only after this exact resumed executor's authenticated plan command commits.
   * Runtime-first ordering fails closed after a crash; external edits never call
   * this method and cannot silently renew the stale continuation's authority. */
  advanceContinuationRevision(key: InternalWaitTurn, stableTurnId: string,
    executor: { sessionId: string; workerGeneration: number }, expectedRevision: number, nextRevision: number): void {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1
      || !Number.isSafeInteger(nextRevision) || nextRevision !== expectedRevision + 1) throw new Error('invalid continuation revision');
    if (!isPlainObject(executor) || !isNonEmptyString(executor.sessionId)
      || !Number.isSafeInteger(executor.workerGeneration) || executor.workerGeneration < 1) throw new Error('stale continuation revision');
    this.mutate(key, previous => {
      if (!previous || previous.phase !== 'resumed' || previous.wake?.stableTurnId !== stableTurnId
        || previous.wake.execution?.sessionId !== executor.sessionId || previous.wake.execution.workerGeneration !== executor.workerGeneration
        || previous.planRevision !== expectedRevision) throw new Error('stale continuation revision');
      return { ...previous, planRevision: nextRevision, updatedAt: Date.now() };
    });
  }
  claimStopAttempt(key:InternalWaitTurn,now=Date.now()):boolean {
    validateTimestamp(now);
    let claimed=false;
    this.mutate(key,previous=>{
      if(!previous)throw new Error('missing stop wait');
      if(previous.phase!=='stopping')return previous;
      if(previous.nextStopAttemptAt!==undefined&&previous.nextStopAttemptAt>now&&previous.nextStopAttemptAt-now<=MAX_STOP_BACKOFF_MS)return previous;
      claimed=true;
      const priorAttempts=typeof previous.stopAttempts==='number'&&Number.isSafeInteger(previous.stopAttempts)&&previous.stopAttempts>=0?previous.stopAttempts:0;
      const attempts=priorAttempts<Number.MAX_SAFE_INTEGER?priorAttempts+1:Number.MAX_SAFE_INTEGER;
      const backoffMs=Math.min(MAX_STOP_BACKOFF_MS,30_000*2**Math.min(attempts-1,4));
      const nextStopAttemptAt=now<=Number.MAX_SAFE_INTEGER-backoffMs?now+backoffMs:Number.MAX_SAFE_INTEGER;
      return {...previous,stopAttempts:attempts,nextStopAttemptAt,updatedAt:now};
    });return claimed;
  }
  markReconciliation(key: InternalWaitTurn, stage: 'stop'|'wake', reason: string, now=Date.now()): void {
    validateTimestamp(now);
    if (stage !== 'stop' && stage !== 'wake') throw new Error('invalid reconciliation stage');
    if (!isNonEmptyString(reason)) throw new Error('invalid reconciliation reason');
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
    validateTimestamp(now);
    if (cancellation) {
      if (!isPlainObject(cancellation)) throw new Error('invalid cancellation executor');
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
    validateTimestamp(now);
    if (!isPlainObject(receipt) || !isNonEmptyString(receipt.messageId)) throw new Error('original delivery receipt mismatch');
    this.mutate(key, previous => {
      if (!previous || receipt.chatId !== previous.origin.chatId || receipt.rootMessageId !== previous.origin.rootMessageId) throw new Error('original delivery receipt mismatch');
      if (previous.phase === 'aborted') throw new Error('cannot deliver aborted internal wait');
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
    validateTimestamp(now);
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
        if (row.phase === 'delivered' && !row.delivery) throw new Error('invalid wait receipt');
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
        const json = readBoundedRegularFile(path);
        if (json === undefined) continue;
        const raw = JSON.parse(json) as InternalParentWaitRecord;
        if (!isPlainObject(raw) || !isPlainObject(raw.turn)) throw new Error('corrupt internal parent wait; refusing reset');
        validateKey(raw.turn);
        if (`${hash(tuple(raw.turn))}.json` !== name) throw new Error('internal wait path mismatch');
        this.hotScanPreloaded = { expectedName: name, rawJson: json };
        let record: InternalParentWaitRecord | undefined;
        try {
          record = this.read(raw.turn);
        } finally {
          this.hotScanPreloaded = undefined;
        }
        if (!record || `${hash(tuple(record.turn))}.json` !== name) throw new Error('internal wait path mismatch');
        result.push(record);
      } catch (error) { if (onCorrupt) onCorrupt(path, error); else throw error; }
    }
    return result;
  }
  // Atomic file publication changes the directory's metadata across processes.
  // Safety-critical predicates cannot rely on a five-minute watchdog. Capture
  // the stamp before scanning so a concurrent publication forces another pass.
  private directoryRevision(): string {
    try {
      const stat = statSync(this.directory, {bigint:true});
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
  private readonly inFlightTicks = new Map<string, Promise<void>>();
  constructor(readonly store: InternalParentWaitStore, private readonly host: InternalParentWaitHost) {}
  async park(request: InternalWaitRequest): Promise<'waiting' | 'stopping' | 'refused'> {
    const record = this.store.prepare(request);
    if (record.phase === 'aborted' || record.phase === 'cancelled_waiting_delivery') return 'refused';
    if (record.phase !== 'stopping') return 'waiting';
    if(!this.store.claimStopAttempt(record.turn))return 'stopping';
    const outcome = await this.host.interruptExactTurn(record);
    const latest = this.store.read(record.turn);
    if (outcome === 'confirmed') {
      if (!latest || latest.phase === 'aborted' || latest.phase === 'cancelled_waiting_delivery') return 'refused';
      if (latest.phase === 'stopping') {
        const confirmed = this.store.confirmTerminal(record.turn, record.execution);
        return (confirmed.phase === 'aborted' || confirmed.phase === 'cancelled_waiting_delivery') ? 'refused' : 'waiting';
      }
      return 'waiting';
    }
    if (outcome === 'refused') {
      if (!latest || latest.phase === 'aborted' || latest.phase === 'cancelled_waiting_delivery') return 'refused';
      if (latest.phase === 'stopping') {
        try {
          this.store.abortBeforeStop(record.turn, 'native stop definitively refused');
          return 'refused';
        } catch (error) {
          const after = this.store.read(record.turn);
          if (after && after.phase !== 'stopping') {
            return (after.phase === 'aborted' || after.phase === 'cancelled_waiting_delivery') ? 'refused' : 'waiting';
          }
          throw error;
        }
      }
      return 'waiting';
    }
    if (latest && (latest.phase === 'aborted' || latest.phase === 'cancelled_waiting_delivery')) return 'refused';
    if (latest && latest.phase !== 'stopping') return 'waiting';
    return 'stopping';
  }
  async tick(key: InternalWaitTurn): Promise<void> {
    validateKey(key);
    const tickKey = hash(tuple(key));
    const existing = this.inFlightTicks.get(tickKey);
    if (existing) return existing;
    const run = this.runTick(key).finally(() => {
      if (this.inFlightTicks.get(tickKey) === run) this.inFlightTicks.delete(tickKey);
    });
    this.inFlightTicks.set(tickKey, run);
    return run;
  }
  private async runTick(key: InternalWaitTurn): Promise<void> {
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
    let outcome: 'accepted' | 'refused' | 'unknown';
    try {
      outcome = await this.host.dispatchWake(record, { stableTurnId, queueAfterActiveTurn: true, beforeDispatch: dispatch => {
        if (claimed) return false;
        if (this.host.sessionState(record!) === 'busy' || this.host.sessionState(record!) === 'starting') return false;
        const ok = this.store.claimWake(key, stableTurnId, Date.now(), dispatch);
        if (ok) claimed = true;
        return ok;
      } });
    } catch (error) {
      if (claimed) {
        try { this.store.markReconciliation(key, 'wake', 'native_input_acceptance_unproven'); } catch { /* preserve original dispatch error */ }
      }
      throw error;
    }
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
