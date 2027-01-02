import * as asyncTriggerStore from './async-trigger-store.js';
import { logger } from '../utils/logger.js';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { creatorBirthKey, type CreatorBirth } from './creator-birth.js';
import type { ExecutionCapacitySubject, ExecutionCapacityGrant } from '../workflows/v3/runtime-host-contract.js';
import type { CliTurnPayload, FrozenSessionReplyContext, Session, TrustedCaller } from '../types.js';
import type { ForkResumeOrTurnId, ForkWorkerOptions } from '../core/worker-pool.js';
import type { ExecutionConcurrencyPolicy } from '../core/execution-capacity-policy.js';
import { mutateExecutionCapacity, mutateExecutionCapacityWithSession, readExecutionCapacityState, readExecutionCapacityRecord, freezeLegacySessionCreatorBirth, getOwnedSession } from './session-store.js';
import { claudePtyTerminalProofMatches, type ClaudePtyTerminalProof } from './claude-pty-capacity-recovery.js';

export type ExecutionCapacityPhase = 'reserved' | 'executing' | 'waiting_for_capacity' | 'idle' | 'reconciliation_required' | 'cancelled' | 'rejected';
/** Set only by the synchronous worker-spawn catch after proving no child was
 * returned. A same-boot retry of that exact prepared head may reserve it again
 * instead of mistaking it for a user duplicate. */
export const TRANSIENT_WORKER_SPAWN_RETRY_REASON = 'transient_worker_spawn_retryable';

/** Active same-boot retry operations that own a durable fenced head. An absent
 * entry may be adopted only by another bounded retry, never by a direct fork. */
const transientWorkerSpawnRetryOwners = new Map<string, string>();
function transientWorkerSpawnRetryOwnerKey(botId: string, sessionId: string, requestId: string, bootId: string): string {
  return JSON.stringify([botId, sessionId, requestId, bootId]);
}
function transientWorkerSpawnRetryOwnerAllowed(key: string, retryOwner: string | undefined): boolean {
  if (!retryOwner) return false;
  const active = transientWorkerSpawnRetryOwners.get(key);
  return active === undefined || active === retryOwner;
}
export function releaseTransientWorkerSpawnRetryOwner(args: {
  botId: string; sessionId: string; bootId: string; retryOwner: string;
}): void {
  for (const [key, owner] of transientWorkerSpawnRetryOwners) {
    if (owner !== args.retryOwner) continue;
    const [botId, sessionId, , bootId] = JSON.parse(key) as [string, string, string, string];
    if (botId === args.botId && sessionId === args.sessionId && bootId === args.bootId) {
      transientWorkerSpawnRetryOwners.delete(key);
    }
  }
}

export interface ExecutionCapacityProjection {
  phase: ExecutionCapacityPhase;
  initiator: string;
  token?: string;
  queuedAt?: number;
  reason?: string;
  pendingInputs: number;
  queuePosition?: number;
  queueLane?: 'warm';
  detachedBackgroundTasks?: number;
}
export interface ExecutionCapacityCompletedTurn {
  turnId: string;
  dispatchAttempt?: number;
  generation: number;
  completedAt: number;
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'ambiguous' | 'superseded';
  finalDelivered?: boolean;
  finalMessageId?: string;
}
export interface CapacityQueueNotice {
  requestId: string; position: number; activeCount?: number; queuedAt: number; uuid: string;
  state: 'pending' | 'unknown' | 'sent' | 'suppressed';
  messageId?: string;
}
export interface CapacityRequest {
  id: string;
  kind: 'fork' | 'input' | 'adopt' | 'v3_attempt';
  snapshot?: Record<string, unknown>;
  executionKind?: 'scheduled';
  adoptOptions?: { restoredFromMetadata?: boolean; atMostOnce?: boolean; trustedCaller?: TrustedCaller };
  payload: CliTurnPayload;
  /** SHA-256 of JSON.stringify(payload) retained after settled history compaction
   *  so duplicate/conflict checks stay exact without storing full turn prompts. */
  payloadSha256?: string;
  /** Frozen action caller, distinct from the session's immutable creator. */
  trustedCaller?: TrustedCaller;
  turnId: string;
  dispatchAttempt?: number;
  resume?: ForkResumeOrTurnId;
  /** An empty start queued while this worker generation was live: it is there to
   * replace that CLI, not one started later. */
  replacesGeneration?: number;
  /** Only a newly admitted ordinary empty start may coalesce into an equivalent
   * later worker. Legacy records and explicit lifecycle operations must dispatch. */
  coalesceEmptyStart?: true;
  forkOptions?: Pick<ForkWorkerOptions, 'memoryNoticeAudience' | 'deferDuringDeviceIsolation' | 'reattachLiveBackend' | 'deploymentContinuation' | 'remoteResumeMode'>;
  inputOptions?: { atMostOnce?: true; durablePrimaryInbox?: true; codexAppSteerable?: true; codexAppReceiveSteer?: true; codexAppSubstituteKey?: string; trustedCaller?: TrustedCaller; queueAfterActiveTurn?: true; purgeUndersizedImages?: true; notifyRejection?: false; failedTurnResendOf?: string };
  replyContext?: FrozenSessionReplyContext;
  state: 'prepared' | 'attempted' | 'submitted' | 'terminal';
  generation?: number;
  admittedAt: number;
  outcome?: 'not_started' | 'cancelled' | 'rejected' | 'superseded';
  /** Frozen pre-dispatch terminal evidence; the session can accept later turns. */
  terminalReason?: string;
  terminalAt?: number;
  /** The async result authority has durably accepted this terminal outcome. */
  terminalAcknowledged?: boolean;
  /** True only when the terminal was decided before any IPC dispatch (still in
   * pending, or a `prepared` inFlight). Post-dispatch `attempted/submitted`
   * teardown keeps the native completion/dispatch-unknown recovery semantics and
   * must not be promoted to a non-overridable `turn_terminal`. */
  terminalPreDispatch?: boolean;
}
export function executionCapacityTrustedCaller(request: CapacityRequest): TrustedCaller | undefined {
  // Legacy queued forks/adopts already carry their authenticated caller in
  // these envelopes. Never substitute creator/owner/history for a missing one.
  const resumeCaller = typeof request.resume === 'object' && request.resume !== null
    ? request.resume.trustedCaller : undefined;
  const callers = [request.trustedCaller, request.inputOptions?.trustedCaller,
    resumeCaller, request.adoptOptions?.trustedCaller, request.payload.trustedCaller]
    .filter((caller): caller is TrustedCaller => caller !== undefined);
  if (callers.some(caller => !isDeepStrictEqual(caller, callers[0]))) {
    throw new Error('execution capacity caller identity conflict');
  }
  return callers[0];
}

export interface ExecutionCapacityRecord {
  sessionId: string;
  /** Internal CAS metadata; never projected as a quota or configuration value. */
  revision?: number;
  subject?: ExecutionCapacitySubject;
  launchStage?: 'planned' | 'create_intent' | 'bound' | 'spawn_intent' | 'init_intent' | 'input_intent' | 'native_accepted' | 'main_terminal' | 'outer_closed' | 'settled';
  ownerEpoch?: string;
  recoveryFence?: { bootId: string; backendKey: string };
  leaseIdentity?: string;
  stopProof?: string;
  terminalProof?: string;
  creatorBirth?: CreatorBirth;
  creatorOpenId?: string;
  scheduled?: boolean;
  initiator: string;
  phase: ExecutionCapacityPhase;
  token?: string;
  order: number;
  queuedAt?: number;
  /** Durable backoff for an exact input refused before any spawn intent. */
  retryNotBefore?: number;
  reason?: string;
  pending: CapacityRequest[];
  inFlight: CapacityRequest[];
  history: CapacityRequest[];
  workerGeneration?: number;
  workerPid?: number;
  workerProcStart?: string;
  spawnAttempted?: boolean;
  reservedAt?: number;
  lastProgressAt?: number;
  lastDeliveredAt?: number;
  warmContinuation?: boolean;
  backgroundTasks?: number;
  detachedBackgroundTasks?: number;
  lastCompletedTurn?: ExecutionCapacityCompletedTurn;
  sawWorking?: boolean;
  bootId?: string;
  queueNotice?: CapacityQueueNotice;
  priorQueueNotices?: CapacityQueueNotice[];
}
export interface ExecutionCapacityState {
  version: 1;
  botId: string;
  nextOrder: number;
  /** Durable timestamp of the latest cold-start wave for this receiving Bot. */
  lastColdStartAt?: number;
  cursor?: string;
  initiators?: string[];
  records: Record<string, ExecutionCapacityRecord>;
}
export type CapacityAdmission =
  | { kind: 'dispatch'; token: string; ownerEpoch?: string; request: CapacityRequest }
  | { kind: 'waiting' | 'duplicate' }
  | { kind: 'rejected'; reason: string };

/** Read an exact turn's durable outcome, never infer it from a session's latest
 * projection (which may already describe a different queued/running turn). */
export function executionCapacityTerminalForTurn(botId: string, sessionId: string, turnId: string): {
  triggerId: string; reason: string; finishedAt?: number;
} | undefined {
  const record = readExecutionCapacityRecord(botId, sessionId);
  if (!record || record.subject?.kind === 'v3_attempt') return;
  const request = [...record.history].reverse().find(input => input.turnId === turnId && input.state === 'terminal'
    && input.terminalPreDispatch === true
    && (input.outcome === 'rejected' || input.outcome === 'cancelled'));
  if (!request) return;
  return { triggerId: turnId, reason: request.terminalReason ?? `capacity_request_${request.outcome}`,
    finishedAt: request.terminalAt };
}

function finiteTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function safeFiniteMax(...values: Array<number | undefined>): number {
  let max = 0;
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > max) max = value;
  }
  return max;
}
function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}
function suppressPendingQueueNotice(record: ExecutionCapacityRecord): void {
  if (record.queueNotice?.state === 'pending') {
    record.queueNotice.state = 'suppressed';
  }
}
const held = (record: ExecutionCapacityRecord): boolean => record.token !== undefined;
const creatorId = (row: Session): string | undefined => row.creatorBirth
  ? row.creatorBirth.kind === 'unattributed' ? undefined : row.creatorBirth.stableId : row.creatorOpenId;
const initiatorFor = (botId: string, row: Session): string => row.creatorBirth
  ? creatorBirthKey(botId, row.creatorBirth) : JSON.stringify([botId, row.creatorOpenId ?? null]);
const perCreatorLimit = (policy: ExecutionConcurrencyPolicy, creator: string | undefined, scheduled = false): number => {
  if (scheduled && policy.exemptScheduledPerCreator) return Infinity;
  const key = creator ?? '__missing_creator__';
  return (Object.hasOwn(policy.perInitiator, key) ? policy.perInitiator[key] : undefined) ?? policy.defaultPerInitiator;
};
const projection = (record: ExecutionCapacityRecord): ExecutionCapacityProjection => ({
  phase: record.phase, initiator: record.initiator, token: record.token,
  queuedAt: record.queuedAt, reason: record.reason, pendingInputs: record.pending.length,
  queuePosition: record.queueNotice?.position,
  ...(record.phase === 'waiting_for_capacity' && record.warmContinuation ? { queueLane: 'warm' as const } : {}),
  ...(record.detachedBackgroundTasks ? { detachedBackgroundTasks: record.detachedBackgroundTasks } : {}),
});
function publish(rows: Map<string, Session>, record: ExecutionCapacityRecord): void {
  const row = rows.get(record.sessionId);
  if (row) row.executionCapacity = projection(record);
}
function room(state: ExecutionCapacityState, initiator: string, creator: string | undefined, policy: ExecutionConcurrencyPolicy, scheduled = false): boolean {
  const active = Object.values(state.records).filter(held);
  return active.length < policy.totalPerBot && active.filter(record => record.initiator === initiator
    && !(record.scheduled && policy.exemptScheduledPerCreator)).length < perCreatorLimit(policy, creator, scheduled);
}
function reserve(state: ExecutionCapacityState, record: ExecutionCapacityRecord, request: CapacityRequest, bootId: string): CapacityAdmission {
  const now = Date.now();
  record.token = randomUUID();
  record.ownerEpoch = randomUUID();
  record.recoveryFence = undefined;
  record.reservedAt = now;
  record.lastProgressAt = now;
  record.phase = 'reserved';
  record.reason = undefined;
  record.retryNotBefore = undefined;
  record.bootId = bootId;
  // Keep the previous background ownership while the new request is merely
  // prepared. A real worker/IPC/ACK boundary starts the new observation below.
  record.lastCompletedTurn = undefined;
  record.lastDeliveredAt = undefined;
  record.warmContinuation = undefined;
  record.sawWorking = false;
  record.spawnAttempted = false;
  record.workerGeneration = undefined;
  record.workerPid = undefined;
  record.workerProcStart = undefined;
  if (record.subject?.kind === 'v3_attempt') {
    record.launchStage = 'planned'; record.ownerEpoch = randomUUID();
    record.leaseIdentity = undefined; record.stopProof = undefined; record.terminalProof = undefined;
  }
  record.inFlight.push(request);
  record.queuedAt = undefined;
  suppressPendingQueueNotice(record);
  state.cursor = record.initiator;
  return { kind: 'dispatch', token: record.token, ownerEpoch: record.ownerEpoch, request: structuredClone(request) };
}
function deferredUnspawnedWorkerGeneration(record: ExecutionCapacityRecord): number | undefined {
  return record.reason === 'worker_spawn_retry_deferred'
    && typeof record.workerGeneration === 'number'
    && Number.isSafeInteger(record.workerGeneration)
    ? record.workerGeneration : undefined;
}
function retainLatestResolved<T>(values: T[], resolved: (value: T) => boolean): T[] {
  let remaining = 128;
  // Unresolved responsibility is never charged to or evicted by this window.
  return [...values].reverse().filter(value => !resolved(value) || remaining-- > 0).reverse();
}
const MAX_SETTLED_HISTORY_PAYLOAD_BYTES = 256;
const CLOSED_CAPACITY_RECORD_RETENTION_MS = 24 * 60 * 60_000;
function capacityPayloadDigest(payload: CliTurnPayload): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}
/** What an input says, without the time it arrived: that differs when one that
 * was never sent is delivered again. */
function capacityPayloadText(payload: CliTurnPayload): string {
  return JSON.stringify(payload.rerouteEnvelope
    ? { ...payload, rerouteEnvelope: { ...payload.rerouteEnvelope, createdAt: '' } } : payload);
}
function isCompactedEmptyPayload(payload: CliTurnPayload): boolean {
  return payload.content === '' && Object.keys(payload).length === 1;
}
function compactSettledHistoryEntry(record: ExecutionCapacityRecord, input: CapacityRequest): CapacityRequest {
  // Only settled terminal entries that will never be dispatched or retried again
  // may drop their full prompt payload. `not_started` retains its payload for
  // exact retry; unacknowledged pre-dispatch rejections wait for outbox ACK.
  // v3 retains exact terminal input for its lease/settlement recovery contract.
  if (record.subject?.kind === 'v3_attempt' || input.state !== 'terminal' || input.outcome === 'not_started' || executionCapacityTerminalPending(record, input)) {
    return input;
  }
  if (input.payloadSha256 !== undefined && isCompactedEmptyPayload(input.payload)) {
    return input;
  }
  const serializedPayload = JSON.stringify(input.payload);
  if (Buffer.byteLength(serializedPayload, 'utf8') <= MAX_SETTLED_HISTORY_PAYLOAD_BYTES) {
    return input;
  }
  return {
    ...input,
    payload: { content: '' },
    payloadSha256: input.payloadSha256 ?? createHash('sha256').update(serializedPayload, 'utf8').digest('hex'),
  };
}
function latestCapacityRecordActivityMs(record: ExecutionCapacityRecord, row: Session | undefined): number {
  let latest = safeFiniteMax(
    record.lastProgressAt,
    record.lastDeliveredAt,
    record.lastCompletedTurn?.completedAt,
    record.reservedAt,
    record.queuedAt,
  );
  for (const input of record.history) {
    latest = safeFiniteMax(latest, input.terminalAt, input.admittedAt);
  }
  for (const iso of [row?.closedAt, row?.lastMessageAt, row?.createdAt]) {
    if (typeof iso === 'string') {
      const parsed = Date.parse(iso);
      latest = safeFiniteMax(latest, parsed);
    }
  }
  return latest;
}
function isEvictableClosedCapacityRecord(
  record: ExecutionCapacityRecord,
  row: Session | undefined,
  now: number,
): boolean {
  if (record.subject?.kind === 'v3_attempt') return false;
  if (row?.status !== 'closed') return false;
  // Unknown background state is not proof of no work. Only an explicit zero
  // observation (or an authoritative teardown that records zero) may expire.
  if (record.token || record.detachedBackgroundTasks || record.backgroundTasks !== 0) return false;
  if (record.pending.length > 0 || record.inFlight.length > 0) return false;
  if (record.phase !== 'idle' && record.phase !== 'cancelled' && record.phase !== 'rejected') return false;
  if (record.history.some(input => input.outcome === 'not_started' || executionCapacityTerminalPending(record, input))) {
    return false;
  }
  // Older versions left pending notices on cancelled waits. With no remaining
  // input they can never be claimed, but an unknown send may still ACK.
  const blocksEviction = (notice: CapacityQueueNotice) => notice.state === 'unknown'
    || (notice.state === 'pending' && record.phase !== 'cancelled');
  if ((record.queueNotice && blocksEviction(record.queueNotice)) || record.priorQueueNotices?.some(blocksEviction)) return false;
  const lastActivity = latestCapacityRecordActivityMs(record, row);
  return lastActivity > 0 && now - lastActivity >= CLOSED_CAPACITY_RECORD_RETENTION_MS;
}
function appendExecutionCapacityHistory(record: ExecutionCapacityRecord, requests: CapacityRequest[]): void {
  record.history.push(...requests);
  trimExecutionCapacityHistory(record);
}
function trimExecutionCapacityHistory(record: ExecutionCapacityRecord): void {
  // Pre-dispatch rejection has no native terminal. Keep the durable outbox
  // until its exact outcome has reached the async result authority, including
  // turns nobody has polled yet. Only acknowledged history uses the window.
  record.history = retainLatestResolved(record.history, input =>
    !executionCapacityTerminalPending(record, input) && (input.state === 'terminal' || input.outcome !== undefined))
    .map(input => compactSettledHistoryEntry(record, input));
}
export function executionCapacityTerminalPending(record: ExecutionCapacityRecord, input: CapacityRequest): boolean {
  return record.subject?.kind !== 'v3_attempt' && input.state === 'terminal'
    && input.terminalPreDispatch === true
    && (input.outcome === 'rejected' || input.outcome === 'cancelled') && !input.terminalAcknowledged;
}
/** Transfer committed rejections to the existing per-turn result authority. */
export function flushExecutionCapacityTerminals(appId: string, committedRecords?: ExecutionCapacityState['records']): void {
  const records = committedRecords ?? readExecutionCapacityState(appId)?.records ?? {};
  const acknowledged = new Map<string, Set<string>>();
  for (const record of Object.values(records)) {
    for (const request of record.history) {
      if (!executionCapacityTerminalPending(record, request)) continue;
      try {
        // Ordinary IM inputs have no async poll obligation. Existing completion,
        // interrupt and worker failures are stronger than capacity cancellation.
        asyncTriggerStore.settlePendingCapacityTrigger(record.sessionId, request.turnId,
          request.terminalAt ?? Date.now(), appId, request.terminalReason ?? `capacity_request_${request.outcome}`);
        // This is deliberately AFTER the strict result write and OUTSIDE the
        // capacity transaction. Crash/write failure leaves retryable evidence;
        // a repeated handoff never redispatches the rejected input.
        let ids = acknowledged.get(record.sessionId);
        if (!ids) acknowledged.set(record.sessionId, ids = new Set());
        ids.add(request.id);
      } catch (error) {
        logger.warn(`[capacity] Terminal handoff remains pending: ${String(error)}`);
      }
    }
  }
  if (!acknowledged.size) return;
  try {
    // One ledger transaction for the batch, not one full rewrite per rejected
    // input. A failed ACK preserves all evidence and retries idempotently.
    mutateExecutionCapacity(appId, state => {
      for (const [sessionId, ids] of acknowledged) {
        const record = state.records[sessionId];
        if (!record) continue;
        for (const request of record.history) {
          if (ids.has(request.id) && executionCapacityTerminalPending(record, request)) request.terminalAcknowledged = true;
        }
        trimExecutionCapacityHistory(record);
      }
    });
  } catch (error) {
    logger.warn(`[capacity] Terminal acknowledgement remains pending: ${String(error)}`);
  }
}

function trimExecutionCapacityPriorNotices(record: ExecutionCapacityRecord): void {
  if (record.priorQueueNotices) record.priorQueueNotices = retainLatestResolved(record.priorQueueNotices,
    notice => notice.state === 'sent' || notice.state === 'suppressed');
}
function suppressCancelledQueueNotices(record: ExecutionCapacityRecord, scope: 'wait' | 'teardown'): void {
  // Older cancellations can leave unclaimable pending notices in priorQueueNotices.
  // A claimed send can still ACK by UUID after requeue; only teardown retires it.
  for (const notice of [record.queueNotice, ...(record.priorQueueNotices ?? [])]) {
    if (notice && (notice.state === 'pending' || (scope === 'teardown' && notice.state === 'unknown'))) {
      notice.state = 'suppressed';
    }
  }
  trimExecutionCapacityPriorNotices(record);
}
function archive(record: ExecutionCapacityRecord, request: CapacityRequest): void {
  appendExecutionCapacityHistory(record, [{ ...request, state: 'terminal' }]);
}
/** Shared by native terminal observation and exact persisted-terminal recovery. */
export { archive as archiveExecutionCapacityTerminal };
function releaseForegroundSlot(
  record: ExecutionCapacityRecord,
  reason: string | undefined,
  opts: { preserveBackground?: boolean; phase?: ExecutionCapacityPhase } = {},
): boolean {
  if (!record.token) return false;
  const bg = record.backgroundTasks;
  record.token = undefined;
  record.spawnAttempted = false;
  if (opts.preserveBackground && (bg ?? 0) > 0) {
    record.detachedBackgroundTasks = bg;
  } else {
    record.detachedBackgroundTasks = undefined;
  }
  record.phase = opts.phase ?? (record.pending.length ? 'waiting_for_capacity' : 'idle');
  record.reason = reason;
  if (record.phase === 'waiting_for_capacity' && record.pending.length) {
    record.queuedAt = finiteTimestamp(record.queuedAt, finiteTimestamp(record.pending[0].admittedAt, Date.now()));
  }
  return true;
}
function beginMainTaskBackgroundObservation(record: ExecutionCapacityRecord): void {
  record.backgroundTasks = undefined;
  record.detachedBackgroundTasks = undefined;
}
/** Take back an input no worker was handed. The slot goes too, unless a CLI was
 * started for it or other inputs hold it. Undefined: no such input. */
function takeBackPreparedInput(record: ExecutionCapacityRecord, requestId: string, reason: string,
  emptyPhase: 'idle' | 'rejected' = 'idle', outcome: 'not_started' | 'superseded' = 'not_started'): boolean | undefined {
  const idx = record.inFlight.findIndex(item => item.id === requestId && item.state === 'prepared');
  if (idx < 0) return undefined;
  const [removed] = record.inFlight.splice(idx, 1);
  appendExecutionCapacityHistory(record, [{ ...removed, ...(outcome === 'superseded'
    ? { state: 'terminal' as const, outcome, terminalReason: reason, terminalAt: Date.now(), terminalPreDispatch: true }
    : { outcome }) }]);
  return !record.spawnAttempted && record.inFlight.length === 0
    && releaseForegroundSlot(record, reason, {
      preserveBackground: true,
      ...(record.pending.length ? {} : { phase: emptyPhase }),
    });
}
function releaseIfSettled(record: ExecutionCapacityRecord): boolean {
  if (!record.token || record.pending.length > 0 || record.inFlight.length > 0 || record.backgroundTasks !== 0) return false;
  record.token = undefined;
  record.detachedBackgroundTasks = undefined;
  record.phase = record.pending.length ? 'waiting_for_capacity' : 'idle';
  record.spawnAttempted = false;
  if (record.pending.length) {
    record.queuedAt = finiteTimestamp(record.queuedAt, finiteTimestamp(record.pending[0].admittedAt, Date.now()));
  }
  return true;
}
export function seedExistingExecutionCapacity(botId: string, live: Array<{ sessionId: string; generation?: number; backgroundTasks?: number; pid?: number; procStart?: string }>, bootId: string): void {
  if (!live.length) return;
  for (const fact of live) {
    const row = getOwnedSession(fact.sessionId);
    if (row?.status === 'active' && !row.creatorBirth) freezeLegacySessionCreatorBirth(fact.sessionId);
  }
  mutateExecutionCapacity(botId, (state, rows) => {
    const now = Date.now();
    for (const fact of live) {
      const row = rows.get(fact.sessionId);
      if (!row || row.status !== 'active') continue;
      const prior = state.records[fact.sessionId];
      if (prior) {
        if (!prior.creatorBirth && row.creatorBirth) {
          prior.creatorBirth = row.creatorBirth; prior.creatorOpenId = creatorId(row); prior.initiator = initiatorFor(botId, row);
          prior.reason ??= 'legacy_birth_grandfathered'; publish(rows, prior);
        }
        continue;
      }
      const record: ExecutionCapacityRecord = { sessionId: row.sessionId, creatorOpenId: creatorId(row), creatorBirth: row.creatorBirth, scheduled: row.creationSource === 'schedule',
        initiator: initiatorFor(botId, row), phase: 'executing', token: randomUUID(), ownerEpoch: randomUUID(),
        order: state.nextOrder++, pending: [], inFlight: [], history: [], workerGeneration: fact.generation,
        workerPid: fact.pid, workerProcStart: fact.procStart,
        backgroundTasks: safeNonNegativeInt(fact.backgroundTasks), sawWorking: true, spawnAttempted: true, reservedAt: now, lastProgressAt: now, bootId };
      state.records[row.sessionId] = record;
      publish(rows, record);
    }
  });
}

export function admitExecutionCapacity(args: {
  botId: string; sessionId: string; request: CapacityRequest; policy: ExecutionConcurrencyPolicy; bootId: string;
  subject?: ExecutionCapacitySubject; creatorBirth?: CreatorBirth;
  /** Route a new cold start through the durable queue so runtime pacing can
   *  apply before any spawn. Held-session follow-ups ignore this flag. */
  forceQueue?: boolean;
  /** Active bounded retry operation claiming its exact fenced head. */
  retryOwner?: string;
  /** The source delivers a message again when its start failed, with a prompt
   *  built anew: that is the same input, not an edited one. */
  redelivers?: boolean;
}): CapacityAdmission {
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const row = rows.get(args.sessionId);
    const v3 = args.subject?.kind === 'v3_attempt';
    if (v3 && (args.subject!.receiverBot !== args.botId || args.subject!.subjectId !== args.sessionId
      || !args.subject!.runId || !args.subject!.attemptId)) return { kind: 'rejected', reason: 'execution_subject_mismatch' };
    if (!v3 && (!row || row.status !== 'active')) return { kind: 'rejected', reason: 'session_closed_or_missing' };
    if (v3 && row) return { kind: 'rejected', reason: 'execution_subject_session_collision' };
    const birth = v3 ? args.creatorBirth : row?.creatorBirth;
    if (birth && birth.receiverBot !== args.botId) return { kind: 'rejected', reason: 'creator_receiver_mismatch' };
    const creator = v3 ? birth?.kind === 'unattributed' ? undefined : birth?.stableId : creatorId(row!);
    const scheduled = row?.creationSource === 'schedule' || args.request.executionKind === 'scheduled';
    // Bots use exactly the same app-scoped creator key as people. All legacy
    // creator-less rows share one explicit, capped bucket; never borrow owner.
    const initiator = v3 ? birth ? creatorBirthKey(args.botId, birth) : creatorBirthKey(args.botId, { kind: 'unattributed', stableId: '__unattributed__' }) : initiatorFor(args.botId, row!);
    let record = state.records[args.sessionId];
    if (record && v3 && (record.subject?.kind !== 'v3_attempt' || JSON.stringify(record.subject) !== JSON.stringify(args.subject)))
      return { kind: 'rejected', reason: 'execution_subject_changed' };
    if (record && !record.creatorBirth && birth) {
      record.creatorBirth = birth; record.creatorOpenId = creator; record.initiator = initiator;
    }
    if (record && record.initiator !== initiator) return { kind: 'rejected', reason: 'creator_identity_changed' };
    if (record && !record.token) record.scheduled = scheduled;
    const seen = record && [...record.pending, ...record.inFlight, ...record.history].find(request => request.id === args.request.id);
    const replaced = args.redelivers && record && seen && record.history.includes(seen)
      && (seen.outcome === 'not_started' || (!held(record) && seen.terminalPreDispatch === true));
    if (replaced) record.history = record.history.filter(request => request !== seen);
    const previous = replaced ? undefined : seen;
    const transientRetryKey = previous
      ? transientWorkerSpawnRetryOwnerKey(args.botId, args.sessionId, previous.id, args.bootId) : undefined;
    const transientUnspawnedRetry = !!record && !!previous
      && record.bootId === args.bootId
      && record.phase === 'waiting_for_capacity'
      && record.token === undefined
      && record.spawnAttempted !== true
      && record.workerPid === undefined
      && record.workerProcStart === undefined
      && !record.recoveryFence
      && record.inFlight.length === 0
      && record.pending[0] === previous
      && previous.state === 'prepared'
      && previous.outcome === undefined
      && record.reason?.startsWith(`${TRANSIENT_WORKER_SPAWN_RETRY_REASON}:`) === true
      && transientRetryKey !== undefined
      && transientWorkerSpawnRetryOwnerAllowed(transientRetryKey, args.retryOwner);
    // Request identity is immutable in every state. Check content before the
    // held/queued duplicate fast path so edited input is never silently dropped.
    const payloadMatches = previous
      ? (previous.payloadSha256 !== undefined
          ? previous.payloadSha256 === capacityPayloadDigest(args.request.payload)
          : previous.outcome === 'not_started'
            ? capacityPayloadText(previous.payload) === capacityPayloadText(args.request.payload)
            : JSON.stringify(previous.payload) === JSON.stringify(args.request.payload))
      : true;
    if (previous && !payloadMatches) return { kind: 'rejected', reason: 'input_id_conflict' };
    if (previous && !transientUnspawnedRetry && previous.outcome !== 'not_started') return { kind: 'duplicate' };
    const admittedAt = finiteTimestamp(args.request.admittedAt, Date.now());
    const input: CapacityRequest = previous && previous.outcome !== 'not_started' ? { ...structuredClone(previous), state: 'prepared', outcome: undefined,
      generation: undefined, admittedAt } : { ...structuredClone(args.request), admittedAt };
    input.trustedCaller = structuredClone(executionCapacityTrustedCaller(input));
    if (record?.phase === 'reconciliation_required') return { kind: 'rejected', reason: 'submission_requires_reconciliation' };
    if (Buffer.byteLength(JSON.stringify(args.request), 'utf8') > args.policy.maxInputBytes) return { kind: 'rejected', reason: 'input_too_large' };
    if (record && record.pending.length + record.inFlight.length - (transientUnspawnedRetry ? 1 : 0) >= args.policy.maxInputsPerSession) return { kind: 'rejected', reason: 'session_input_queue_full' };
    if (args.policy.enabled && !record?.token && (perCreatorLimit(args.policy, creator, scheduled) === 0 || args.policy.totalPerBot === 0)) return { kind: 'rejected', reason: 'execution_disabled_by_limit' };
    if (!record) {
      record = { sessionId: args.sessionId, subject: args.subject, creatorOpenId: creator, creatorBirth: birth, scheduled, initiator, phase: 'idle',
        order: state.nextOrder++, pending: [], inFlight: [], history: [] };
      state.records[args.sessionId] = record;
    }
    if (previous && held(record)) record.history = record.history.filter(candidate => candidate !== previous);
    if (held(record) && args.forceQueue && record.inFlight.length > 0) {
      record.pending.push(structuredClone(input));
      publish(rows, record);
      return { kind: 'waiting' };
    }
    if (held(record) && !args.forceQueue) {
      if (record.pending.length || record.inFlight.some(request => request.state === 'prepared')) {
        record.pending.push(structuredClone(input));
        publish(rows, record);
        return { kind: 'waiting' };
      }
      record.inFlight.push(structuredClone(input));
      // Prepared delivery has not started a new main task yet; retain any old
      // detached background ownership until the real execution boundary.
      record.lastCompletedTurn = undefined;
      record.lastProgressAt = Date.now();
      publish(rows, record);
      return { kind: 'dispatch', token: record.token!, ownerEpoch: record.ownerEpoch, request: structuredClone(input) };
    }
    // A workerless cold replacement must queue even while its old session lease
    // is still held. The dequeuer replaces that same lease without charging a
    // second slot; only actual live-worker followups may dispatch directly here.
    const sameCreatorWaiting = Object.values(state.records).some(other => other !== record
      && other.initiator === initiator && other.phase === 'waiting_for_capacity' && other.pending.length > 0);
    // A new creator cannot steal a shared total slot from existing waiters.
    const anyWaiting = Object.values(state.records).some(other => other !== record && other.phase === 'waiting_for_capacity' && other.pending.length > 0);
    // A same-session arrival cannot bypass its own durable head while a slot
    // becomes available. The exact transient retry already owns that head and
    // may reserve it ahead of its own followers, but never ahead of other
    // sessions' waiters or without capacity room.
    if ((record.pending.length === 0 || transientUnspawnedRetry) && !sameCreatorWaiting && !anyWaiting && !args.forceQueue
      && (!args.policy.enabled || room(state, initiator, creator, args.policy, scheduled))) {
      if (transientUnspawnedRetry) record.pending.shift();
      if (previous) record.history = record.history.filter(candidate => candidate !== previous);
      const result = reserve(state, record, structuredClone(input), args.bootId);
      publish(rows, record);
      if (transientUnspawnedRetry && transientRetryKey) transientWorkerSpawnRetryOwners.delete(transientRetryKey);
      return result;
    }
    if (record.phase !== 'waiting_for_capacity'
      && Object.values(state.records).filter(other => other.phase === 'waiting_for_capacity' && other.pending.length > 0).length >= args.policy.maxQueuedSessions) return { kind: 'rejected', reason: 'capacity_queue_full' };
    if (record.phase !== 'waiting_for_capacity') {
      const elapsedSinceDelivery = record.lastDeliveredAt !== undefined && Number.isFinite(record.lastDeliveredAt)
        ? admittedAt - record.lastDeliveredAt
        : undefined;
      const isWarm = args.policy.queueStrategy === 'continuous_delivery'
        && !v3
        && elapsedSinceDelivery !== undefined
        && elapsedSinceDelivery >= -5_000
        && elapsedSinceDelivery <= args.policy.warmContinuationWindowMs;
      record.warmContinuation = isWarm ? true : undefined;
      record.order = state.nextOrder++;
      record.retryNotBefore = undefined;
      record.queuedAt = admittedAt;
      if (record.queueNotice) {
        (record.priorQueueNotices ??= []).push(record.queueNotice);
        trimExecutionCapacityPriorNotices(record);
      }
      const aheadCount = Object.values(state.records).filter(other =>
        other !== record && other.phase === 'waiting_for_capacity' && other.pending.length > 0
        && (!isWarm || other.warmContinuation === true)).length;
      // Count other held slots that still represent work. A queued
      // cold-replacement record keeps its old token but has no in-flight work;
      // it is excluded only when zero background tasks were explicitly
      // observed. An undefined background count means "unconfirmed" (terminal
      // frames can precede the final background report), so fail closed and
      // count it. The current record is excluded explicitly: on the
      // cold-replacement path it still holds its own lease while this snapshot
      // is built (its phase only flips to waiting below).
      const activeCount = Object.values(state.records).filter(other => {
        if (other === record || !held(other)) return false;
        const confirmedIdleLease = other.phase === 'waiting_for_capacity'
          && other.inFlight.length === 0
          && other.backgroundTasks === 0;
        return !confirmedIdleLease;
      }).length;
      record.queueNotice = { requestId: input.id, position: 1 + aheadCount, activeCount,
        queuedAt: input.admittedAt, uuid: randomUUID(), state: 'pending' };
    }
    if (transientUnspawnedRetry) record.pending.shift();
    if (previous) record.history = record.history.filter(candidate => candidate !== previous);
    record.phase = 'waiting_for_capacity';
    if (transientUnspawnedRetry) {
      // This return ends the explicit retry operation. Keep the exact head in
      // place, but transfer it to the ordinary drain instead of leaving a
      // record-wide same-boot fence with no remaining retry owner.
      record.pending.unshift(structuredClone(input));
      record.reason = 'worker_spawn_retry_deferred';
    } else {
      record.pending.push(structuredClone(input));
    }
    publish(rows, record);
    if (transientUnspawnedRetry && transientRetryKey) transientWorkerSpawnRetryOwners.delete(transientRetryKey);
    return { kind: 'waiting' };
  });
}

/** Select exactly one durable head. The caller dispatches outside this SQLite
 * transaction. Configuration/access are rechecked on every dequeue. */
export function dequeueExecutionCapacity(args: {
  botId: string; policy: ExecutionConcurrencyPolicy; bootId: string; now: number;
  allowed: (row: Session, request: CapacityRequest) => boolean;
  allowedSubject?: (record: ExecutionCapacityRecord, request: CapacityRequest) => boolean;
  registered: (sessionId: string) => boolean;
  canSendFollowup: (sessionId: string) => boolean;
  /** Mark a selected reservation as a new cold start and persist its wave time.
   * Undefined means pacing is disabled and no timestamp is written. */
  isColdStart?: (record: ExecutionCapacityRecord) => boolean;
  /** Queued inputs that will never start. Called inside the transaction. */
  onDropped?: (sessionId: string, inputs: readonly CapacityRequest[], reason: string) => void;
}): {
  sessionId: string;
  token: string;
  ownerEpoch?: string;
  request: CapacityRequest;
  unspawnedWorkerGeneration?: number;
} | undefined {
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const now = finiteTimestamp(args.now, Date.now());
    for (const record of Object.values(state.records)) {
      const row = rows.get(record.sessionId);
      if (record.phase !== 'waiting_for_capacity' || !record.pending.length) continue;
      const v3 = record.subject?.kind === 'v3_attempt';
      const queuedAt = finiteTimestamp(record.queuedAt, finiteTimestamp(record.pending[0].admittedAt, now));
      const reason = !v3 && (!row || row.status !== 'active') ? 'session_closed'
        : now - queuedAt >= args.policy.maxWaitMs ? 'capacity_wait_expired'
        : !v3 && record.initiator !== initiatorFor(args.botId, row!) ? 'creator_identity_changed'
        : (v3 ? args.allowedSubject && !args.allowedSubject(record, record.pending[0]) : !args.allowed(row!, record.pending[0])) ? 'permission_revoked'
        : args.policy.enabled && (perCreatorLimit(args.policy, record.creatorOpenId, record.scheduled) === 0 || args.policy.totalPerBot === 0) ? 'execution_disabled_by_limit' : undefined;
      if (reason) {
        args.onDropped?.(record.sessionId, record.pending, reason);
        appendExecutionCapacityHistory(record, record.pending.map(input => ({ ...input, state: 'terminal' as const,
          outcome: reason === 'session_closed' ? 'cancelled' as const : 'rejected' as const,
          terminalReason: reason, terminalAt: now, terminalPreDispatch: true })));
        record.pending = [];
        record.warmContinuation = undefined;
        record.retryNotBefore = undefined;
        suppressPendingQueueNotice(record);
        if (record.token !== undefined) {
          if (record.inFlight.length === 0) {
            releaseForegroundSlot(record, reason, { phase: reason === 'session_closed' ? 'cancelled' : 'rejected' });
          } else {
            record.phase = record.inFlight.some(input => input.state !== 'prepared') ? 'executing' : 'reserved';
            record.reason = reason;
          }
        } else {
          record.phase = reason === 'session_closed' ? 'cancelled' : 'rejected';
          record.reason = reason;
        }
        publish(rows, record);
      }
    }
    const followups = Object.values(state.records).filter(record => record.subject?.kind !== 'v3_attempt' && held(record) && record.phase !== 'reconciliation_required'
      && record.pending.length && record.inFlight.every(request => request.state !== 'prepared') && args.canSendFollowup(record.sessionId))
      .sort((a, b) => finiteTimestamp(a.pending[0].admittedAt, 0) - finiteTimestamp(b.pending[0].admittedAt, 0));
    for (const followup of followups) {
      const row = rows.get(followup.sessionId);
      const request = followup.pending[0];
      const followupReason = !row || row.status !== 'active' ? 'session_closed'
        : followup.initiator !== initiatorFor(args.botId, row) ? 'creator_identity_changed'
        : !args.allowed(row, request) ? 'permission_revoked' : undefined;
      if (!followupReason) {
        followup.pending.shift();
        followup.inFlight.push(request);
        if (followup.phase === 'waiting_for_capacity') followup.phase = 'executing';
        followup.warmContinuation = undefined;
        followup.retryNotBefore = undefined;
        suppressPendingQueueNotice(followup);
        followup.lastCompletedTurn = undefined;
        followup.lastProgressAt = now;
        publish(rows, followup);
        return { sessionId: followup.sessionId, token: followup.token!, ownerEpoch: followup.ownerEpoch, request: structuredClone(request) };
      }
      followup.reason = followupReason;
      args.onDropped?.(followup.sessionId, followup.pending, followupReason);
      // Preserve rejected/cancelled exact inputs, not a synthetic replay.
      appendExecutionCapacityHistory(followup, followup.pending.map(input => ({ ...input, state: 'terminal' as const,
        outcome: followupReason === 'session_closed' ? 'cancelled' as const : 'rejected' as const,
        terminalReason: followupReason, terminalAt: now, terminalPreDispatch: true })));
      followup.pending = [];
      followup.warmContinuation = undefined;
      followup.retryNotBefore = undefined;
      suppressPendingQueueNotice(followup);
      publish(rows, followup);
    }
    const waiters = Object.values(state.records).filter(record => record.phase === 'waiting_for_capacity'
      && record.pending.length
      // Same-boot transient heads belong exclusively to their explicit bounded
      // retry. This durable fence also covers abort/final-settlement failures:
      // releasing an in-memory ticket must never make the old input executable.
      // A new boot may recover it through the ordinary startup reconciliation.
      && !(record.bootId === args.bootId
        && record.reason?.startsWith(`${TRANSIENT_WORKER_SPAWN_RETRY_REASON}:`) === true)
      // A held lease with outstanding inFlight work can only be replaced after
      // its exact receipt settles; legacy corrupted records are handled by the
      // expiry/recovery paths instead of rotating the lease here.
      && !(record.token !== undefined && record.inFlight.length > 0)
      && (!Number.isFinite(record.retryNotBefore) || record.retryNotBefore! <= now)).sort((a, b) => a.order - b.order);
    if (!waiters.length) return undefined;
    if (args.policy.queueStrategy === 'fifo') {
      for (const record of waiters) {
        if (!args.registered(record.sessionId)) continue;
        const selfLeaseReplacement = record.subject?.kind !== 'v3_attempt'
          && record.token !== undefined && record.inFlight.length === 0;
        if (args.policy.enabled && !selfLeaseReplacement && !room(state, record.initiator, record.creatorOpenId, args.policy, record.scheduled)) continue;
        const request = record.pending.shift()!;
        const unspawnedWorkerGeneration = deferredUnspawnedWorkerGeneration(record);
        const result = reserve(state, record, request, args.bootId);
        if (result.kind === 'dispatch' && args.isColdStart?.(record) === true) state.lastColdStartAt = now;
        publish(rows, record);
        if (result.kind === 'dispatch') return {
          sessionId: record.sessionId, token: result.token, ownerEpoch: result.ownerEpoch, request: result.request,
          ...(unspawnedWorkerGeneration !== undefined ? { unspawnedWorkerGeneration } : {}),
        };
      }
      return undefined;
    }
    const creators = state.initiators ??= [...new Set(Object.values(state.records).sort((a, b) => a.order - b.order).map(record => record.initiator))];
    for (const record of waiters) if (!creators.includes(record.initiator)) creators.push(record.initiator);
    // Keep the cursor in the complete creator ring even when its queue is empty:
    // deleting it here would repeatedly restart at the oldest creator and starve others.
    const cursorIndex = creators.indexOf(state.cursor ?? '');
    const roundRobin = cursorIndex < 0 ? creators : [...creators.slice(cursorIndex + 1), ...creators.slice(0, cursorIndex + 1)];
    const pickRoundRobin = (pool: ExecutionCapacityRecord[]) => {
      if (!pool.length) return undefined;
      for (const initiator of roundRobin) {
        const record = pool.find(candidate => candidate.initiator === initiator);
        if (!record || !args.registered(record.sessionId)) continue;
        const selfLeaseReplacement = record.subject?.kind !== 'v3_attempt'
          && record.token !== undefined && record.inFlight.length === 0;
        if (args.policy.enabled && !selfLeaseReplacement && !room(state, record.initiator, record.creatorOpenId, args.policy, record.scheduled)) continue;
        const request = record.pending.shift()!;
        const unspawnedWorkerGeneration = deferredUnspawnedWorkerGeneration(record);
        const result = reserve(state, record, request, args.bootId);
        if (result.kind === 'dispatch' && args.isColdStart?.(record) === true) state.lastColdStartAt = now;
        publish(rows, record);
        if (result.kind === 'dispatch') return {
          sessionId: record.sessionId, token: result.token, ownerEpoch: result.ownerEpoch, request: result.request,
          ...(unspawnedWorkerGeneration !== undefined ? { unspawnedWorkerGeneration } : {}),
        };
      }
      return undefined;
    };
    if (args.policy.queueStrategy === 'continuous_delivery') {
      const selectedWarm = pickRoundRobin(waiters.filter(record => record.warmContinuation === true));
      if (selectedWarm) return selectedWarm;
      return pickRoundRobin(waiters.filter(record => record.warmContinuation !== true));
    }
    return pickRoundRobin(waiters);
  });
}
export function markExecutionCapacityDispatch(botId: string, sessionId: string, token: string, requestId: string, generation?: number, worker?: { pid?: number; procStart?: string; ownerEpoch?: string }): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    const request = record?.inFlight.find(input => input.id === requestId);
    if (!record || record.token !== token || !request || !capacityEpochMatches(record, worker?.ownerEpoch)
      || record.phase === 'reconciliation_required') throw new Error('execution capacity reservation lost before IPC');
    request.state = 'attempted';
    request.generation = generation;
    record.workerGeneration = generation;
    record.workerPid = worker?.pid;
    record.workerProcStart = worker?.procStart;
    record.phase = 'executing';
    record.lastProgressAt = Date.now();
    beginMainTaskBackgroundObservation(record);
    publish(rows, record);
  });
}
/** Revalidate after any user/runtime callback, immediately before native IPC.
 * This is a current owned-store barrier, not another dispatch or release. */
export function assertExecutionCapacityDispatch(botId: string, sessionId: string, token: string, requestId: string,
  generation: number, worker: { pid?: number; procStart?: string; ownerEpoch?: string }): void {
  mutateExecutionCapacity(botId, state => {
    const record = state.records[sessionId];
    const input = record?.inFlight.find(request => request.id === requestId);
    if (!record || record.token !== token || !capacityEpochMatches(record, worker.ownerEpoch)
      || record.phase === 'reconciliation_required' || record.workerGeneration !== generation
      || record.workerPid !== worker.pid || record.workerProcStart !== worker.procStart || !input
      || input.generation !== generation || (input.state !== 'attempted' && input.state !== 'submitted')) {
      throw new Error('execution capacity reservation lost at native IPC boundary');
    }
  });
}
export function markExecutionCapacitySpawn(botId: string, sessionId: string, token: string, generation: number, ownerEpoch?: string): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || record.token !== token || !capacityEpochMatches(record, ownerEpoch)
      || record.phase === 'reconciliation_required') throw new Error('execution capacity reservation lost before spawn');
    record.spawnAttempted = true;
    record.workerPid = undefined;
    record.workerProcStart = undefined;
    record.workerGeneration = generation;
    publish(rows, record);
  });
}
/** Bind the process actually returned by fork; an unbound intent is UNKNOWN. */
export function bindExecutionCapacityWorker(botId: string, sessionId: string, token: string, generation: number,
  worker: { pid?: number; procStart?: string }, ownerEpoch?: string): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || record.token !== token || !record.spawnAttempted || record.workerGeneration !== generation
      || !capacityEpochMatches(record, ownerEpoch) || record.phase === 'reconciliation_required') {
      throw new Error('execution capacity reservation lost before worker binding');
    }
    record.workerPid = worker.pid;
    record.workerProcStart = worker.procStart;
    beginMainTaskBackgroundObservation(record);
    publish(rows, record);
  });
}
/** Record which live worker a session-saved input is about to be handed to. The
 * activation queue sends it without the dispatch barrier above, and a slot taken
 * while the CLI was already up knows no worker yet, so that worker's events
 * could never settle the input. It stays `prepared`: the saved copy is replayed
 * if the worker dies before the CLI takes it. */
export function bindExecutionCapacitySavedInput(botId: string, sessionId: string, turnId: string, dispatchAttempt: number | undefined,
  generation: number, worker: { pid?: number; procStart?: string; ownerEpoch?: string }, runtimeSession?: Session): void {
  let boundRequestId: string | undefined;
  const committed = mutateExecutionCapacityWithSession(botId, sessionId, (state, rows, row) => {
    const record = state.records[sessionId];
    if (!record?.token || record.phase === 'reconciliation_required' || !capacityEpochMatches(record, worker.ownerEpoch)) return undefined;
    const request = record.inFlight.find(input => input.state === 'prepared' && input.turnId === turnId
      && input.dispatchAttempt === dispatchAttempt);
    if (!request) return undefined;
    if (record.workerGeneration !== generation) {
      record.workerGeneration = generation;
      record.workerPid = worker.pid;
      record.workerProcStart = worker.procStart;
    }
    row.queuedActivationCapacityRequestId = request.id;
    boundRequestId = request.id;
    publish(rows, record);
    return true;
  });
  if (committed && boundRequestId && runtimeSession) {
    runtimeSession.queuedActivationCapacityRequestId = boundRequestId;
  }
}
/** Return an unstarted reservation to its exact queue, never replay attempted work. */
export function deferExecutionCapacityStart(botId: string, sessionId: string,
  receipt: { token: string; ownerEpoch?: string; requestId: string }, now: number, retryDelayMs: number,
  maxQueuedSessions = Infinity): boolean {
  if (!Number.isFinite(now) || !Number.isFinite(retryDelayMs) || retryDelayMs <= 0) return false;
  const delayMs = Math.max(1, Math.floor(retryDelayMs));
  const retryNotBefore = now + delayMs;
  if (!Number.isFinite(retryNotBefore)) return false;
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || rows.get(sessionId)?.status !== 'active' || record.subject?.kind === 'v3_attempt'
      || record.token !== receipt.token || !capacityEpochMatches(record, receipt.ownerEpoch)
      || record.spawnAttempted || record.inFlight.length !== 1
      || record.inFlight[0].id !== receipt.requestId || record.inFlight[0].state !== 'prepared') return false;
    if (Object.values(state.records).filter(other => other.phase === 'waiting_for_capacity' && other.pending.length > 0).length >= maxQueuedSessions) return false;
    record.pending.unshift(...record.inFlight);
    record.inFlight = [];
    record.token = undefined;
    record.phase = 'waiting_for_capacity';
    record.reason = 'host_memory';
    record.queuedAt = finiteTimestamp(record.pending[0].admittedAt, now);
    record.retryNotBefore = retryNotBefore;
    publish(rows, record);
    return true;
  });
}
/** Roll back only a same-boot, synchronous spawn-call failure for which the
 * caller can prove no ChildProcess was ever returned. This is deliberately not
 * driven by missing PID alone: cross-boot/unbound intent stays UNKNOWN/fenced. */
export function rollbackExecutionCapacityUnspawnedStart(args: {
  botId: string;
  sessionId: string;
  token: string;
  ownerEpoch?: string;
  bootId: string;
  reason: string;
  retryOwner?: string;
}): boolean {
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const record = state.records[args.sessionId];
    if (!record?.token || record.subject?.kind === 'v3_attempt' || record.recoveryFence
      || record.token !== args.token || !capacityEpochMatches(record, args.ownerEpoch)
      || record.bootId !== args.bootId || !record.spawnAttempted
      || record.workerPid !== undefined || record.workerProcStart !== undefined
      || record.inFlight.length === 0 || record.inFlight.some(input => input.state !== 'prepared')) return false;
    record.pending.unshift(...record.inFlight);
    record.inFlight = [];
    releaseForegroundSlot(record, args.reason, { phase: 'waiting_for_capacity', preserveBackground: true });
    publish(rows, record);
    const retryKey = transientWorkerSpawnRetryOwnerKey(args.botId, args.sessionId, record.pending[0].id, args.bootId);
    if (args.reason.startsWith(`${TRANSIENT_WORKER_SPAWN_RETRY_REASON}:`)) {
      if (args.retryOwner) transientWorkerSpawnRetryOwners.set(retryKey, args.retryOwner);
    } else {
      transientWorkerSpawnRetryOwners.delete(retryKey);
    }
    return true;
  });
}

/** Settle only the head whose bounded synchronous-spawn retry was exhausted.
 * Leaving it pending would let a later capacity drain execute work after the
 * original ingress told the user that delivery failed. Other queued followers
 * stay in order and remain eligible for the normal drain. */
export function discardTransientUnspawnedExecutionCapacityRetry(args: {
  botId: string;
  sessionId: string;
  bootId: string;
  reason: string;
}): boolean {
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const record = state.records[args.sessionId];
    const head = record?.pending[0];
    if (!record || !head
      || record.bootId !== args.bootId
      || record.phase !== 'waiting_for_capacity'
      || record.token !== undefined
      || record.spawnAttempted === true
      || record.workerPid !== undefined
      || record.workerProcStart !== undefined
      || record.recoveryFence
      || record.inFlight.length !== 0
      || head.state !== 'prepared'
      || head.outcome !== undefined
      || record.reason?.startsWith(`${TRANSIENT_WORKER_SPAWN_RETRY_REASON}:`) !== true) return false;
    record.pending.shift();
    appendExecutionCapacityHistory(record, [{ ...head, outcome: 'not_started' }]);
    record.phase = record.pending.length ? 'waiting_for_capacity' : 'idle';
    record.reason = args.reason;
    record.retryNotBefore = undefined;
    record.queuedAt = record.pending[0]?.admittedAt;
    record.warmContinuation = undefined;
    suppressPendingQueueNotice(record);
    publish(rows, record);
    return true;
  });
}

/** `liveInputId`: the input a live worker was not handed. What that worker is
 * already running keeps the slot; only the input itself is over. */
export function failExecutionCapacityStart(botId: string, sessionId: string, token: string, reason: string, ownerEpoch?: string, liveInputId?: string): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || record.token !== token || !capacityEpochMatches(record, ownerEpoch)) return;
    if (liveInputId !== undefined && !record.inFlight.some(input => input.id === liveInputId && input.state !== 'prepared')) {
      if (takeBackPreparedInput(record, liveInputId, reason, 'rejected') !== undefined) publish(rows, record);
      return;
    }
    // Prepared describes input delivery, not process absence. A spawn intent
    // can already own a live worker before bootstrap/IPC; only the existing
    // exact recovery/teardown proof may release that reservation.
    if (record.spawnAttempted || record.inFlight.some(request => request.state === 'attempted' || request.state === 'submitted')) {
      record.phase = 'reconciliation_required';
      record.reason = reason;
    } else {
      const policyRefusal = reason === 'capacity_wait_expired' || reason === 'permission_revoked';
      appendExecutionCapacityHistory(record, record.inFlight.map(input => policyRefusal
        ? { ...input, state: 'terminal' as const, outcome: 'rejected' as const,
          terminalReason: reason, terminalAt: Date.now(), terminalPreDispatch: true }
        : { ...input, outcome: 'not_started' as const }));
      record.inFlight = [];
      record.token = undefined;
      record.warmContinuation = undefined;
      record.phase = record.pending.length ? 'waiting_for_capacity' : 'rejected';
      if (record.pending.length) {
        record.order = state.nextOrder++;
        record.queuedAt ??= record.pending[0].admittedAt;
      }
      record.spawnAttempted = false;
      record.reason = reason;
    }
    publish(rows, record);
  });
}
export function observeExecutionCapacityInput(botId: string, sessionId: string, turnId: string, generation: number, dispatchAttempt?: number, ownerEpoch?: string): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.workerGeneration !== generation || !capacityEpochMatches(record, ownerEpoch)) return;
    let accepted = false;
    for (const request of record.inFlight) if (request.turnId === turnId && request.dispatchAttempt === dispatchAttempt) {
      request.state = 'submitted';
      request.generation = generation;
      if (record.phase === 'reserved') record.phase = 'executing';
      accepted = true;
    }
    if (accepted) beginMainTaskBackgroundObservation(record);
    record.lastProgressAt = Date.now();
    publish(rows, record);
  });
}
/** Atomically persist the activation ACK's Session mutation and the matching
 * capacity acceptance. A failed COMMIT leaves both durable shapes unchanged. */
export function commitExecutionCapacityInputAcceptance(args: {
  botId: string;
  sessionId: string;
  token: string;
  ownerEpoch?: string;
  turnId: string;
  requestId?: string;
  generation: number;
  dispatchAttempt?: number;
  updateSession: (row: Session) => void;
}): boolean {
  return mutateExecutionCapacityWithSession(args.botId, args.sessionId, (state, rows, row) => {
    const record = state.records[args.sessionId];
    if (record?.token !== args.token || record.workerGeneration !== args.generation
      || !capacityEpochMatches(record, args.ownerEpoch)) return undefined;
    let accepted = false;
    for (const request of record.inFlight) if (request.turnId === args.turnId && request.dispatchAttempt === args.dispatchAttempt
      && (!args.requestId || request.id === args.requestId)) {
      request.state = 'submitted';
      request.generation = args.generation;
      if (record.phase === 'reserved') record.phase = 'executing';
      accepted = true;
    }
    const acceptedInFlight = accepted;
    if (!accepted) {
      // A native terminal can arrive before the adapter's queued ACK. Its exact
      // archived identity is already acceptance proof; retry remains idempotent.
      accepted = record.history.some(request => request.turnId === args.turnId
        && request.dispatchAttempt === args.dispatchAttempt && request.state === 'terminal'
        && request.outcome === undefined && (!args.requestId || request.id === args.requestId)
        && (request.generation === args.generation
          || (request.generation === undefined && record.lastCompletedTurn?.turnId === args.turnId
            && record.lastCompletedTurn.dispatchAttempt === args.dispatchAttempt
            && record.lastCompletedTurn.generation === args.generation)));
    }
    if (!accepted) return undefined;
    args.updateSession(row);
    if (acceptedInFlight) beginMainTaskBackgroundObservation(record);
    record.lastProgressAt = Date.now();
    publish(rows, record);
    return true;
  }) === true;
}
export interface ExecutionCapacityTurnSettleOptions {
  status?: ExecutionCapacityCompletedTurn['status'];
  deliveredFinal?: { messageId: string };
  inputsPending?: boolean;
  backgroundTasks?: number;
  releaseOnDeliveredFinal?: boolean;
  now?: number;
}
export function settleExecutionCapacityTurnWithOutcome(
  botId: string,
  sessionId: string,
  turnId: string,
  generation: number,
  dispatchAttempt?: number,
  ownerEpoch?: string,
  options?: ExecutionCapacityTurnSettleOptions,
): { settled: boolean; released: boolean } {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.workerGeneration !== generation || !capacityEpochMatches(record, ownerEpoch)) {
      return { settled: false, released: false };
    }
    const now = options?.now ?? Date.now();
    const status = options?.status ?? 'completed';
    // The worker holding this slot finished the turn, so a saved input it was
    // never seen to accept has run as well.
    const completed = record.inFlight.filter(request => request.turnId === turnId
      && (request.generation === generation || request.state === 'prepared') && request.dispatchAttempt === dispatchAttempt);
    for (const request of completed) archive(record, request);
    record.inFlight = record.inFlight.filter(request => !completed.includes(request));
    const matchesRecordedCompleted = record.lastCompletedTurn?.turnId === turnId
      && record.lastCompletedTurn.dispatchAttempt === dispatchAttempt
      && record.lastCompletedTurn.generation === generation;
    if (completed.length > 0 || (record.inFlight.length === 0 && options !== undefined && (!record.lastCompletedTurn || matchesRecordedCompleted))) {
      record.lastCompletedTurn = {
        turnId,
        dispatchAttempt,
        generation,
        completedAt: now,
        status,
        ...(options?.deliveredFinal?.messageId ? { finalDelivered: true, finalMessageId: options.deliveredFinal.messageId } : {}),
      };
      record.lastProgressAt = now;
    }
    const reportedBg = safeNonNegativeInt(options?.backgroundTasks);
    const canReleaseDelivered = options !== undefined
      && options.releaseOnDeliveredFinal !== false
      && record.subject?.kind !== 'v3_attempt'
      && record.phase !== 'reconciliation_required'
      && status === 'completed'
      && !!options.deliveredFinal?.messageId
      && !options.inputsPending
      && record.inFlight.length === 0
      && record.pending.length === 0
      && (completed.length > 0 || (matchesRecordedCompleted && record.lastCompletedTurn?.status === 'completed'));
    if (canReleaseDelivered) {
      if (reportedBg !== undefined && reportedBg > 0) record.backgroundTasks = reportedBg;
      const reason = (record.backgroundTasks ?? 0) > 0
        ? 'foreground_delivered_background_detached'
        : 'foreground_delivered';
      const released = releaseForegroundSlot(record, reason, { preserveBackground: true });
      if (released) record.lastDeliveredAt = now;
      publish(rows, record);
      return { settled: completed.length > 0, released };
    }
    // Require a subsequent background observation: a terminal can precede the
    // worker's final backgroundTasks frame and is not itself proof of zero.
    if (completed.length) {
      record.backgroundTasks = reportedBg !== undefined && reportedBg > 0 ? reportedBg : undefined;
    }
    publish(rows, record);
    return { settled: completed.length > 0, released: false };
  });
}
export function settleExecutionCapacityTurn(botId: string, sessionId: string, turnId: string, generation: number, dispatchAttempt?: number, ownerEpoch?: string): boolean {
  return settleExecutionCapacityTurnWithOutcome(botId, sessionId, turnId, generation, dispatchAttempt, ownerEpoch).settled;
}
/** Out-of-order settlement: when the final delivery receipt commits AFTER
 *  turn_terminal(completed), verify exact (turn, attempt, generation) and
 *  release the foreground slot while keeping real background counts intact. */
export function observeExecutionCapacityFinalDelivery(args: {
  botId: string;
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
  generation: number;
  ownerEpoch?: string;
  messageId: string;
  inputsPending?: boolean;
  releaseOnDeliveredFinal?: boolean;
  now?: number;
}): boolean {
  if (!args.messageId || args.releaseOnDeliveredFinal === false) return false;
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const record = state.records[args.sessionId];
    if (!record?.token || record.subject?.kind === 'v3_attempt'
      || record.phase === 'reconciliation_required'
      || record.workerGeneration !== args.generation
      || !capacityEpochMatches(record, args.ownerEpoch)) return false;
    const now = args.now ?? Date.now();
    record.lastProgressAt = now;
    if (args.inputsPending || record.inFlight.length > 0 || record.pending.length > 0) {
      publish(rows, record);
      return false;
    }
    const last = record.lastCompletedTurn;
    if (!last || last.status !== 'completed' || last.turnId !== args.turnId
      || last.dispatchAttempt !== args.dispatchAttempt || last.generation !== args.generation) {
      publish(rows, record);
      return false;
    }
    last.finalDelivered = true;
    last.finalMessageId = args.messageId;
    const reason = (record.backgroundTasks ?? 0) > 0
      ? 'foreground_delivered_background_detached'
      : 'foreground_delivered';
    const released = releaseForegroundSlot(record, reason, { preserveBackground: true });
    if (released) record.lastDeliveredAt = now;
    publish(rows, record);
    return released;
  });
}
/** Roll back an exact unsubmitted `prepared` input when direct live-worker send
 *  fails before IPC dispatch, preventing a permanent stale inFlight leak. */
export function rollbackExecutionCapacityPreparedInput(
  botId: string,
  sessionId: string,
  token: string,
  requestId: string,
  reason: string,
  ownerEpoch?: string,
): boolean {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.token !== token || !capacityEpochMatches(record, ownerEpoch)
      || record.phase === 'reconciliation_required') return false;
    const released = takeBackPreparedInput(record, requestId, reason);
    if (released === undefined) return false;
    publish(rows, record);
    return released;
  });
}
/** A coalesced start was satisfied by an equivalent live worker. Archive that
 * exact request as a non-retryable terminal outcome, not an unsent failure. */
export function supersedeExecutionCapacityPreparedInput(
  botId: string,
  sessionId: string,
  token: string,
  requestId: string,
  reason: string,
  ownerEpoch?: string,
): boolean {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.token !== token || !capacityEpochMatches(record, ownerEpoch)
      || record.phase === 'reconciliation_required') return false;
    const released = takeBackPreparedInput(record, requestId, reason, 'idle', 'superseded');
    if (released === undefined) return false;
    publish(rows, record);
    return released;
  });
}
/** Post-ready worker crash/retirement exit reconciliation when no persistent
 *  backend survives. Never replays attempted/submitted inputs; releases the
 *  dead foreground slot and quarantines uncertain inputs for visibility. */
export function reconcileExecutionCapacityWorkerExit(args: {
  botId: string;
  sessionId: string;
  generation: number;
  token: string;
  ownerEpoch?: string;
  backingAbsent: boolean;
  reason?: string;
}): boolean {
  if (!args.backingAbsent) return false;
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const record = state.records[args.sessionId];
    if (!record?.token || record.subject?.kind === 'v3_attempt' || record.recoveryFence
      || record.token !== args.token || record.workerGeneration !== args.generation
      || !capacityEpochMatches(record, args.ownerEpoch)) return false;
    const hasUncertain = record.inFlight.some(input => input.state === 'attempted' || input.state === 'submitted');
    if (hasUncertain) {
      record.lastDeliveredAt = undefined;
      record.warmContinuation = undefined;
      releaseForegroundSlot(record, args.reason ?? 'worker_exited_outcome_unknown', { phase: 'reconciliation_required' });
      publish(rows, record);
      return true;
    }
    if (record.inFlight.length > 0) {
      // Every remaining input is still 'prepared': the IPC dispatch barrier
      // never ran, so the CLI never observed it. Requeue at the head (same
      // guarantee as H5a/H5b) rather than archiving it as not_started, which
      // would silently drop a user turn without a failure callback.
      record.pending.unshift(...record.inFlight);
      record.inFlight = [];
      releaseForegroundSlot(record, args.reason ?? 'worker_exited_before_input', { phase: 'waiting_for_capacity' });
      publish(rows, record);
      return true;
    }
    record.backgroundTasks = 0;
    releaseForegroundSlot(record, args.reason ?? 'worker_exit_settled');
    publish(rows, record);
    return true;
  });
}
export interface ExecutionCapacityRuntimeInspection {
  hasLiveWorker: boolean;
  workerGeneration?: number;
  screenStatus?: string;
  /** Event-only fallback for transports that suppress card live-work episodes. */
  screenTurnId?: string;
  screenTurnGeneration?: number;
  /** Existing worker-pool live-work episode semantics: newer turn, newer
   *  dispatchAttempt, or directSubmit after the last completed terminal. */
  hasPostTerminalLiveWork?: boolean;
  backgroundTaskCount?: number;
  idleSinceAt?: number;
  usageLimitSinceAt?: number;
  lastActivityAt?: number;
  inputsPending?: boolean;
  /** True only when queued activation/pending follow-up turns exist outside
   *  the already-inFlight unsettled accepted turn (used by idleUnsettledStaleMs). */
  hasQueuedPendingInputs?: boolean;
  deliveredFinalMessageId?: string;
  /** When external OS/filesystem probes were collected outside the SQLite
   *  transaction, bind them to the exact (token, revision) snapshot observed. */
  probeToken?: string;
  probeRevision?: number;
  workerPidGone?: boolean;
  backingProbe?: 'exists' | 'missing' | 'unknown';
  nonPersistentBackend?: boolean;
  ptyTerminalProof?: ClaudePtyTerminalProof;
}
export interface ExecutionCapacityReconcileResult {
  released: Array<{ sessionId: string; reason: string }>;
  staleObserved: Array<{ sessionId: string; silentMs: number }>;
}
/** Level-triggered single-transaction reconciler run inside housekeeping.
 *  Repairs missed screen edges, late TurnSendLedger finals, post-terminal
 *  lingering background timeouts, stuck idle turns, usage-limit waits, and
 *  provably-dead workers/backends without extra whole-ledger reads. */
export function reconcileExecutionCapacityStaleSlots(args: {
  botId: string;
  policy: ExecutionConcurrencyPolicy;
  bootId: string;
  now: number;
  inspect: (record: Readonly<ExecutionCapacityRecord>, row: Session | undefined) => ExecutionCapacityRuntimeInspection;
}): ExecutionCapacityReconcileResult {
  return mutateExecutionCapacity(args.botId, (state, rows) => {
    const released: Array<{ sessionId: string; reason: string }> = [];
    const staleObserved: Array<{ sessionId: string; silentMs: number }> = [];
    const { policy, bootId } = args;
    const now = finiteTimestamp(args.now, Date.now());
    for (const record of Object.values(state.records)) {
      const row = rows.get(record.sessionId);
      if (isEvictableClosedCapacityRecord(record, row, now)) {
        delete state.records[record.sessionId];
        // Keep the Session projection in the same transaction as authority
        // deletion; a stale non-empty projection must not outlive its record.
        if (row?.executionCapacity !== undefined) row.executionCapacity = undefined;
        continue;
      }
      // Compact any pre-existing uncompacted settled history entries (including
      // closed/idle records after upgrading from older builds); no-op once done.
      for (let i = 0; i < record.history.length; i++) {
        const compacted = compactSettledHistoryEntry(record, record.history[i]!);
        if (compacted !== record.history[i]) record.history[i] = compacted;
      }
      if (!record.token || record.subject?.kind === 'v3_attempt') continue;
      const info = args.inspect(record, row);
      const externalProbeFresh = info.probeToken === undefined
        || (info.probeToken === record.token && info.probeRevision === (record.revision ?? 0));
      const workerPidGone = externalProbeFresh ? info.workerPidGone : undefined;
      const backingProbe = externalProbeFresh ? info.backingProbe : undefined;
      const nonPersistentBackend = externalProbeFresh ? info.nonPersistentBackend : undefined;
      const ptyTerminalProof = externalProbeFresh ? info.ptyTerminalProof : undefined;
      const deliveredFinalMessageId = externalProbeFresh ? info.deliveredFinalMessageId : undefined;
      const observedBg = info.backgroundTaskCount === undefined ? undefined : safeNonNegativeInt(info.backgroundTaskCount);
      const baseActivity = safeFiniteMax(
        record.lastProgressAt,
        record.lastCompletedTurn?.completedAt,
        info.lastActivityAt,
        record.reservedAt,
      );

      // H5a: Periodic re-probe for quarantined reconciliation_required slots still holding a token.
      if (record.phase === 'reconciliation_required') {
        if (!info.hasLiveWorker && workerPidGone) {
          if (ptyTerminalProof && claudePtyTerminalProofMatches(ptyTerminalProof, row, record)) {
            record.backgroundTasks = 0;
            record.recoveryFence = undefined;
            releaseForegroundSlot(record, 'pty_terminal_tasks_reconciled');
            record.bootId = bootId;
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'pty_terminal_tasks_reconciled' });
            continue;
          }
          if (backingProbe === 'missing') {
            const attempted = record.inFlight.some(input => input.state !== 'prepared');
            // The fence guards a slot that may still be running something.
            record.recoveryFence = undefined;
            if (attempted) {
              releaseForegroundSlot(record, 'submission_outcome_unknown', { phase: 'reconciliation_required' });
            } else if (record.inFlight.length > 0) {
              record.pending.unshift(...record.inFlight);
              record.inFlight = [];
              releaseForegroundSlot(record, 'backing_absent_reconciled', { phase: 'waiting_for_capacity' });
            } else {
              record.backgroundTasks = 0;
              releaseForegroundSlot(record, 'backing_absent_reconciled');
            }
            record.bootId = bootId;
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: record.reason ?? 'backing_absent_reconciled' });
            continue;
          }
          if (nonPersistentBackend && Number.isFinite(policy.reconciliationStaleMs)
            && now - safeFiniteMax(record.lastProgressAt, record.reservedAt) >= policy.reconciliationStaleMs) {
            const attempted = record.inFlight.some(input => input.state !== 'prepared');
            record.recoveryFence = undefined;
            if (attempted) {
              releaseForegroundSlot(record, 'pty_worker_gone_reconciled', { phase: 'reconciliation_required' });
            } else if (record.inFlight.length > 0) {
              record.pending.unshift(...record.inFlight);
              record.inFlight = [];
              releaseForegroundSlot(record, 'pty_worker_gone_reconciled', { phase: 'waiting_for_capacity' });
            } else {
              record.backgroundTasks = 0;
              releaseForegroundSlot(record, 'pty_worker_gone_reconciled');
            }
            record.bootId = bootId;
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'pty_worker_gone_reconciled' });
            continue;
          }
        }
        continue;
      }

      if (record.recoveryFence) continue;

      // H5b: Unstarted `reserved` slot stuck past reservedStaleMs with no spawn and no live worker.
      if (record.phase === 'reserved' && !record.spawnAttempted && !info.hasLiveWorker
        && record.inFlight.every(input => input.state === 'prepared')
        && Number.isFinite(policy.reservedStaleMs)
        && now - finiteTimestamp(record.reservedAt, now) >= policy.reservedStaleMs) {
        if (record.inFlight.length > 0) {
          record.pending.unshift(...record.inFlight);
          record.inFlight = [];
        }
        releaseForegroundSlot(record, 'reserved_stale_timeout');
        publish(rows, record);
        released.push({ sessionId: record.sessionId, reason: 'reserved_stale_timeout' });
        continue;
      }

      // H5c: Current-boot worker died without an exit-release callback and no backing survives.
      if (record.bootId === bootId && record.spawnAttempted && !info.hasLiveWorker
        && workerPidGone && (nonPersistentBackend || backingProbe === 'missing')) {
        const hasUncertain = record.inFlight.some(input => input.state === 'attempted' || input.state === 'submitted');
        if (hasUncertain) {
          releaseForegroundSlot(record, 'worker_exited_outcome_unknown', { phase: 'reconciliation_required' });
        } else if (record.inFlight.length > 0) {
          // All inputs are still 'prepared' (never crossed the IPC dispatch
          // barrier): requeue them like H5a/H5b instead of archiving a turn the
          // CLI never saw as not_started and silently dropping it.
          record.pending.unshift(...record.inFlight);
          record.inFlight = [];
          releaseForegroundSlot(record, 'worker_exited_before_input', { phase: 'waiting_for_capacity' });
        } else {
          record.backgroundTasks = 0;
          releaseForegroundSlot(record, 'worker_exit_reconciled');
        }
        publish(rows, record);
        released.push({ sessionId: record.sessionId, reason: record.reason ?? 'worker_exit_reconciled' });
        continue;
      }

      // Empty inFlight alone is not terminal evidence: seeded/adopted live
      // workers have no reconstructed accepted-input records. A live working
      // frame must never reach post-terminal release checks merely because time
      // elapsed; non-terminal CLIs can still use an explicit idle/limited frame.
      // Empty inFlight alone is not terminal evidence: seeded/adopted live
      // workers have no reconstructed accepted-input records. Reuse the same
      // post-terminal live-work episode semantics as the card path so newer
      // turns, newer attempts and direct submits veto H1/H2/H3/H4 alike. An
      // event-only turn/generation conflict is a second guard for apiOnly and
      // other transports that suppress the card episode entirely.
      const completedTurn = record.lastCompletedTurn;
      const screenIsWorking = info.hasLiveWorker
        && (info.screenStatus === 'working' || info.screenStatus === 'analyzing');
      const workingConflictsCompletedTurn = completedTurn !== undefined && screenIsWorking
        && info.screenTurnId !== undefined
        && (info.screenTurnId !== completedTurn.turnId
          || (info.screenTurnGeneration !== undefined && completedTurn.generation !== undefined
            && info.screenTurnGeneration !== completedTurn.generation));
      const hasPostTerminalEvidence = !info.hasPostTerminalLiveWork && !workingConflictsCompletedTurn
        && (completedTurn !== undefined
          || info.screenStatus === 'idle' || info.screenStatus === 'limited');
      // Post-terminal checks (main turn inFlight is empty, no queued followups or pending inputs).
      if (hasPostTerminalEvidence && record.inFlight.length === 0 && record.pending.length === 0 && !info.inputsPending) {
        // H1: Late/out-of-band exact-attempt final delivery receipt in TurnSendLedger.
        if (policy.releaseOnDeliveredFinal && record.lastCompletedTurn?.status === 'completed'
          && deliveredFinalMessageId) {
          record.lastCompletedTurn.finalDelivered = true;
          record.lastCompletedTurn.finalMessageId = deliveredFinalMessageId;
          if (record.backgroundTasks === undefined && (observedBg ?? 0) > 0) {
            record.backgroundTasks = observedBg;
          }
          const reason = (record.backgroundTasks ?? 0) > 0
            ? 'foreground_delivered_background_detached'
            : 'foreground_delivered';
          releaseForegroundSlot(record, reason, { preserveBackground: true });
          record.lastDeliveredAt = now;
          publish(rows, record);
          released.push({ sessionId: record.sessionId, reason });
          continue;
        }

        // H2: Missed post-terminal idle+bg=0 edge (screen became idle before turn_terminal).
        if (info.hasLiveWorker && info.workerGeneration === record.workerGeneration
          && record.backgroundTasks === undefined && info.screenStatus === 'idle'
          && (info.backgroundTaskCount === undefined || observedBg === 0)) {
          const terminalAt = finiteTimestamp(record.lastCompletedTurn?.completedAt,
            finiteTimestamp(record.lastProgressAt, finiteTimestamp(record.reservedAt, now)));
          if (now - terminalAt >= policy.postTerminalIdleGraceMs) {
            record.backgroundTasks = 0;
            releaseForegroundSlot(record, 'post_terminal_idle_reconciled', { phase: 'idle' });
            if (!record.lastCompletedTurn || record.lastCompletedTurn.status === 'completed') {
              record.lastDeliveredAt = now;
            }
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'post_terminal_idle_reconciled' });
            continue;
          }
        }

        // H4a: Settled turn sitting in rate-limit (`limited`) wait.
        if (info.hasLiveWorker && info.workerGeneration === record.workerGeneration
          && info.screenStatus === 'limited' && Number.isFinite(policy.usageLimitReleaseMs)) {
          const limitedSince = finiteTimestamp(info.usageLimitSinceAt,
            finiteTimestamp(record.lastProgressAt, finiteTimestamp(record.reservedAt, now)));
          if (now - limitedSince >= policy.usageLimitReleaseMs) {
            releaseForegroundSlot(record, 'usage_limit_yielded', { preserveBackground: true });
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'usage_limit_yielded' });
            continue;
          }
        }

        // H3: T2 safety-bounded timeout for post-terminal lingering background / unconfirmed slot with zero progress.
        if (Number.isFinite(policy.postTerminalStaleMs) && baseActivity > 0
          && now - baseActivity >= policy.postTerminalStaleMs) {
          if (record.backgroundTasks === undefined && (observedBg ?? 0) > 0) {
            record.backgroundTasks = observedBg;
          }
          releaseForegroundSlot(record, 'post_terminal_stale_timeout', { preserveBackground: true });
          publish(rows, record);
          released.push({ sessionId: record.sessionId, reason: 'post_terminal_stale_timeout' });
          continue;
        }
      }

      // Executing checks (inFlight non-empty).
      if (record.inFlight.length > 0 && record.inFlight.every(input => input.state !== 'prepared')) {
        // H4b: Live worker continuously idle with 0 background tasks despite missed turn_terminal.
        if (info.hasLiveWorker && info.workerGeneration === record.workerGeneration
          && record.pending.length === 0 && !(info.hasQueuedPendingInputs ?? false)
          && info.screenStatus === 'idle' && (info.backgroundTaskCount === undefined || observedBg === 0)
          && info.idleSinceAt !== undefined && Number.isFinite(info.idleSinceAt) && Number.isFinite(policy.idleUnsettledStaleMs)) {
          const idleClock = safeFiniteMax(baseActivity, info.idleSinceAt);
          if (now - idleClock >= policy.idleUnsettledStaleMs) {
            appendExecutionCapacityHistory(record, record.inFlight.map(input => ({
              ...input,
              state: 'terminal' as const,
              terminalReason: 'idle_unsettled_timeout',
              terminalAt: now,
            })));
            record.inFlight = [];
            record.backgroundTasks = 0;
            releaseForegroundSlot(record, 'idle_unsettled_timeout', { phase: 'idle' });
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'idle_unsettled_timeout' });
            continue;
          }
        }

        // H4c: Completely silent execution past executionStaleMs (observe, or release without replay if opted in).
        if (Number.isFinite(policy.executionStaleMs) && baseActivity > 0
          && now - baseActivity >= policy.executionStaleMs) {
          staleObserved.push({ sessionId: record.sessionId, silentMs: now - baseActivity });
          if (policy.staleExecutionRelease && record.phase === 'executing') {
            releaseForegroundSlot(record, 'execution_stale_timeout', {
              preserveBackground: true,
              phase: 'reconciliation_required',
            });
            publish(rows, record);
            released.push({ sessionId: record.sessionId, reason: 'execution_stale_timeout' });
            continue;
          }
        }
      }
      // Seeded/adopted live executions can have no reconstructed inFlight or
      // completed turn. They still have an execution to quarantine on silence,
      // but no input that could ever be replayed by this opt-in release.
      if (record.inFlight.length === 0 && record.pending.length === 0
        && record.phase === 'executing' && record.sawWorking === true
        && !record.lastCompletedTurn && !info.inputsPending
        && info.hasLiveWorker && (info.screenStatus === 'working' || info.screenStatus === 'analyzing')
        && Number.isFinite(policy.executionStaleMs) && baseActivity > 0
        && now - baseActivity >= policy.executionStaleMs) {
        staleObserved.push({ sessionId: record.sessionId, silentMs: now - baseActivity });
        if (policy.staleExecutionRelease) {
          releaseForegroundSlot(record, 'execution_stale_timeout', {
            preserveBackground: true,
            phase: 'reconciliation_required',
          });
          publish(rows, record);
          released.push({ sessionId: record.sessionId, reason: 'execution_stale_timeout' });
          continue;
        }
      }
    }
    return { released, staleObserved };
  });
}
export function observeExecutionCapacityScreen(botId: string, sessionId: string, generation: number, status: string, backgroundTasks: number, options: { mainSettled?: boolean; inputsPending?: boolean; ownerEpoch?: string } = {}): boolean {
  const backgroundCount = safeNonNegativeInt(backgroundTasks);
  if (backgroundCount === undefined) return false;
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.phase === 'reconciliation_required' || record.workerGeneration !== generation || !capacityEpochMatches(record, options.ownerEpoch)) return false;
    if (status === 'working' || status === 'analyzing') record.sawWorking = true;
    record.backgroundTasks = backgroundCount;
    if (status === 'idle' && options.mainSettled && record.sawWorking) {
      // A display hint can settle dispatched work, never an unsent opening.
      const completed = record.inFlight.filter(request => request.state !== 'prepared');
      for (const request of completed) archive(record, request);
      record.inFlight = record.inFlight.filter(request => !completed.includes(request));
    }
    if (status === 'idle' && record.inFlight.length > 0 && record.inFlight.every(request =>
      request.payload.content === '' && !request.payload.codexAppInput)) {
      for (const request of record.inFlight) archive(record, request);
      record.inFlight = [];
    }
    // Empty restore/wake starts have no main input to submit. Their first real
    // idle frame ends startup, but a nonempty prepared opening remains held.
    const released = status === 'idle' && !options.inputsPending && releaseIfSettled(record);
    if (released && (record.lastCompletedTurn?.status === 'completed' || (!record.lastCompletedTurn && record.sawWorking))) {
      record.lastDeliveredAt = Date.now();
    }
    publish(rows, record);
    return released;
  }, status === 'working' || status === 'analyzing' ? {
    sessionId,
    result: false,
    matches: (state, row) => {
      const record = state.records[sessionId];
      return !!record?.token && record.phase !== 'reconciliation_required' && record.workerGeneration === generation
        && capacityEpochMatches(record, options.ownerEpoch)
        && record.sawWorking === true && record.backgroundTasks === backgroundCount
        // A stale session projection still needs the ordinary publication path.
        && JSON.stringify(row.executionCapacity) === JSON.stringify(projection(record));
    },
  } : undefined);
}
export function cancelWaitingExecutionCapacity(botId: string, sessionId: string): boolean {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || held(record) || record.phase === 'reconciliation_required' || record.inFlight.length) return false;
    appendExecutionCapacityHistory(record, record.pending.map(input => ({ ...input, state: 'terminal' as const, outcome: 'cancelled' as const,
      terminalReason: 'capacity_wait_cancelled', terminalAt: Date.now(), terminalPreDispatch: true })));
    record.pending = [];
    record.warmContinuation = undefined;
    suppressCancelledQueueNotices(record, 'wait');
    record.phase = 'cancelled';
    record.retryNotBefore = undefined;
    record.reason = 'capacity_wait_cancelled';
    publish(rows, record);
    return true;
  });
}
/** Id of an empty input that only starts a CLI again, in place of a turn id. */
export const CAPACITY_WAKE_PREFIX = 'capacity-turn-';
/** Turns of a session that wait for a slot. */
export function waitingExecutionCapacityTurns(botId: string, sessionId: string): string[] {
  const record = readExecutionCapacityRecord(botId, sessionId);
  return record && !held(record) ? record.pending.map(input => input.turnId) : [];
}
/** Its CLI is gone but may still run, so it keeps the slot. None of its inputs
 * is sent again: what it was given counts as sent, what waits behind is dropped.
 * Returns the dropped turns; the caller answers for all of them. */
export function giveUpInputsBehindHeldSlot(botId: string, sessionId: string): string[] {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || !held(record) || record.subject?.kind === 'v3_attempt') return [];
    const { pending } = record;
    for (const input of record.inFlight) if (input.state === 'prepared') input.state = 'attempted';
    appendExecutionCapacityHistory(record, pending.map(input => ({ ...input, state: 'terminal' as const, outcome: 'cancelled' as const,
      terminalReason: 'capacity_inputs_abandoned', terminalAt: Date.now(), terminalPreDispatch: true })));
    record.pending = [];
    suppressCancelledQueueNotices(record, 'wait');
    // Frees the slot once the terminal is gone, whether it was taken to start the CLI or not.
    record.phase = 'reconciliation_required';
    record.reason = 'capacity_inputs_abandoned';
    publish(rows, record);
    return pending.map(input => input.turnId);
  });
}
/** Give up the inputs of a session that holds no slot, including those a CLI
 * may have acted on, so that a new one is admitted again. None of them is
 * replayed; the caller answers for the returned turns. Turns in `keep` that
 * still wait go on waiting. */
export function abandonUnheldExecutionCapacity(botId: string, sessionId: string, keep: readonly string[] = []): string[] {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || held(record) || record.recoveryFence || record.subject?.kind === 'v3_attempt') return [];
    const waiting = record.pending.filter(input => keep.includes(input.turnId));
    const inputs = [...record.inFlight, ...record.pending.filter(input => !waiting.includes(input))];
    if (inputs.length === 0 && (waiting.length > 0 || record.phase !== 'reconciliation_required')) return [];
    appendExecutionCapacityHistory(record, inputs.map(input => ({ ...input, state: 'terminal' as const, outcome: 'cancelled' as const,
      terminalReason: 'capacity_inputs_abandoned', terminalAt: Date.now(), terminalPreDispatch: input.state === 'prepared' })));
    record.inFlight = [];
    record.pending = waiting;
    record.warmContinuation = undefined;
    if (waiting.length === 0) suppressCancelledQueueNotices(record, 'wait');
    record.phase = waiting.length > 0 ? 'waiting_for_capacity' : 'cancelled';
    record.retryNotBefore = undefined;
    record.reason = 'capacity_inputs_abandoned';
    publish(rows, record);
    return inputs.map(input => input.turnId);
  });
}
/** Primitive exact snapshot of recovery authority, not an execution counter. */
export interface ExecutionCapacityRecoveryReceipt {
  token: string; ownerEpoch?: string; revision: number;
  workerGeneration?: number; workerPid?: number; workerProcStart?: string;
  spawnAttempted?: boolean; preparedOnly: boolean; staleSnapshot?: boolean;
  backendKey: string; sessionBackendKey: string; digest: string;
}
function capacityBackendKey(row?: Session): string {
  return JSON.stringify([row?.backendType ?? null, row?.persistentBackendTarget ?? null,
    row?.adoptedFrom ?? null, row?.larkAppId ?? null]);
}
export function executionCapacityRecoveryReceipt(record: ExecutionCapacityRecord, row?: Session, backendKey = record.recoveryFence?.backendKey ?? ''): ExecutionCapacityRecoveryReceipt {
  if (!record.token) throw new Error('execution capacity recovery has no held token');
  return Object.freeze({ token: record.token, ownerEpoch: record.ownerEpoch, revision: record.revision ?? 0,
    workerGeneration: record.workerGeneration, workerPid: record.workerPid, workerProcStart: record.workerProcStart,
    spawnAttempted: record.spawnAttempted, preparedOnly: record.inFlight.length > 0 && record.inFlight.every(input => input.state === 'prepared'),
    backendKey, sessionBackendKey: capacityBackendKey(row),
    digest: createHash('sha256').update(JSON.stringify({ record: { ...record, revision: record.revision ?? 0 }, backendKey })).digest('hex') });
}
function recoveryExecutionIdentityMatches(current: ExecutionCapacityRecoveryReceipt, receipt: ExecutionCapacityRecoveryReceipt): boolean {
  return current.backendKey === receipt.backendKey && current.token === receipt.token && current.ownerEpoch === receipt.ownerEpoch
    && current.workerGeneration === receipt.workerGeneration && current.workerPid === receipt.workerPid
    && current.workerProcStart === receipt.workerProcStart && current.spawnAttempted === receipt.spawnAttempted
    && current.sessionBackendKey === receipt.sessionBackendKey;
}
export function recoveryReceiptMatches(record: ExecutionCapacityRecord, receipt: ExecutionCapacityRecoveryReceipt, row?: Session): boolean {
  const current = executionCapacityRecoveryReceipt(record, row, record.recoveryFence?.backendKey ?? receipt.backendKey);
  return recoveryExecutionIdentityMatches(current, receipt) && current.revision === receipt.revision && current.digest === receipt.digest;
}
/**
 * Remote close can await provider cancellation while the still-current worker
 * settles a terminal. That legitimate write advances revision/digest without
 * changing the execution being closed. Re-stamp only after the close path has
 * proved teardown, and only when every immutable execution identity field still
 * matches. Generic recovery/replay continues to require the exact old digest.
 */
export function refreshExecutionCapacityCloseReceipt(record: ExecutionCapacityRecord, row: Session | undefined,
  receipt: ExecutionCapacityRecoveryReceipt): ExecutionCapacityRecoveryReceipt | undefined {
  const current = executionCapacityRecoveryReceipt(record, row, record.recoveryFence?.backendKey ?? receipt.backendKey);
  return recoveryExecutionIdentityMatches(current, receipt)
    ? executionCapacityRecoveryReceipt(record, row, receipt.backendKey) : undefined;
}
/** Commit the old-owner fence before any external liveness/backing probe. */
export function beginExecutionCapacityRecovery(botId: string, sessionId: string, snapshot: ExecutionCapacityRecoveryReceipt,
  bootId: string): ExecutionCapacityRecoveryReceipt | undefined {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record?.token || record.subject?.kind === 'v3_attempt' || record.token !== snapshot.token
      || record.ownerEpoch !== snapshot.ownerEpoch) return undefined;
    const staleSnapshot = !recoveryReceiptMatches(record, snapshot, rows.get(sessionId));
    if (!staleSnapshot && record.recoveryFence?.bootId === bootId && record.recoveryFence.backendKey === snapshot.backendKey) {
      return executionCapacityRecoveryReceipt(record, rows.get(sessionId), snapshot.backendKey);
    }
    record.ownerEpoch = randomUUID();
    record.recoveryFence = { bootId, backendKey: snapshot.backendKey };
    record.bootId = bootId;
    record.phase = 'reconciliation_required';
    record.reason = 'capacity_recovery_fenced';
    publish(rows, record);
    // The central writer advances a changed record exactly once on commit.
    return { ...executionCapacityRecoveryReceipt({ ...record, revision: (record.revision ?? 0) + 1 }, rows.get(sessionId), snapshot.backendKey), staleSnapshot };
  });
}
function capacityEpochMatches(record: ExecutionCapacityRecord, ownerEpoch?: string): boolean {
  // Legacy direct helpers remain usable before any recovery fence. Runtime
  // producers always propagate their original receipt, never borrow fresh epochs.
  return ownerEpoch === undefined ? !record.recoveryFence : record.ownerEpoch === ownerEpoch;
}
/** Recovery never guesses delivery. Absence proof releases execution capacity
 * but keeps uncertain input fenced. A pre-spawn/pre-IPC reservation is replayable.
 * Live/unknown persistent backends retain their single reservation. */
export function reconcileExecutionCapacity(botId: string, sessionId: string, proof: 'live' | 'absent' | 'unknown', bootId: string, expectedToken?: string,
  exact?: { receipt: ExecutionCapacityRecoveryReceipt; kind: 'never_spawned' | 'backing_absent' | 'pty_terminal' | 'unknown'; ptyTerminal?: ClaudePtyTerminalProof }): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    // Stale evidence retains every byte of the newer execution receipt.
    if (!record?.token || (expectedToken !== undefined && record.token !== expectedToken)) return;
    if (exact && (!recoveryReceiptMatches(record, exact.receipt, rows.get(sessionId))
      || record.recoveryFence?.bootId !== bootId || record.recoveryFence.backendKey !== exact.receipt.backendKey)) return;
    if (!exact && record.recoveryFence) return;
    if (record.subject?.kind === 'v3_attempt') {
      record.reason = 'subject_requires_exact_lease_reconciliation'; publish(rows, record); return;
    }
    const attempted = record.inFlight.some(request => request.state !== 'prepared');
    if (proof === 'absent') {
      if (exact?.kind === 'pty_terminal') {
        if (!exact.ptyTerminal || !claudePtyTerminalProofMatches(exact.ptyTerminal, rows.get(sessionId), record)) return;
        record.backgroundTasks = 0;
        record.recoveryFence = undefined;
        releaseForegroundSlot(record, 'pty_terminal_tasks_reconciled');
        record.bootId = bootId;
        publish(rows, record);
        return;
      }
      const neverSpawned = !record.spawnAttempted && record.inFlight.length > 0 && !attempted;
      if (exact ? (exact.kind === 'never_spawned' ? !neverSpawned : exact.kind !== 'backing_absent') : !neverSpawned) return;
      // An unbound spawn intent is UNKNOWN, not an old-PID absence proof.
      if (exact?.kind === 'backing_absent' && record.spawnAttempted && (!record.workerPid || !record.workerProcStart)) return;
      record.recoveryFence = undefined;
      if (attempted) {
        releaseForegroundSlot(record, 'submission_outcome_unknown', { phase: 'reconciliation_required' });
      } else {
        if (record.inFlight.length > 0) {
          record.pending.unshift(...record.inFlight);
          record.inFlight = [];
        }
        if (record.pending.length > 0) {
          releaseForegroundSlot(record, record.reason, { phase: 'waiting_for_capacity' });
        } else {
          record.backgroundTasks = 0;
          releaseForegroundSlot(record, 'backing_absent_reconciled', { phase: 'idle' });
        }
      }
    } else {
      record.phase = attempted ? 'reconciliation_required' : 'reserved';
      record.reason = proof === 'unknown' ? 'backing_process_unreconciled' : attempted ? 'submission_outcome_unknown' : undefined;
    }
    record.bootId = bootId;
    publish(rows, record);
  });
}
/** Suspension stops a runtime, not its unanswered inputs. Exact absence may
 * release the slot, but uncertain inputs remain visible and cannot be replayed. */
export function releaseExecutionCapacityAfterSuspend(botId: string, sessionId: string, generation: number | undefined,
  expectedToken: string, receipt: ExecutionCapacityRecoveryReceipt): boolean {
  return finishExecutionCapacityTeardown(botId, sessionId, generation, expectedToken, receipt, 'suspend');
}

/** Only authoritative teardown (not .killed, registry removal, or worker loss)
 * proves there can be no main/background execution left. */
export function releaseExecutionCapacityAfterTeardown(botId: string, sessionId: string, generation?: number, expectedToken?: string | null,
  receipt?: ExecutionCapacityRecoveryReceipt, exact?: { expectedOwnerEpoch: string | undefined }): boolean {
  return finishExecutionCapacityTeardown(botId, sessionId, generation, expectedToken, receipt, 'cancel', exact);
}
function finishExecutionCapacityTeardown(botId: string, sessionId: string, generation: number | undefined,
  expectedToken: string | null | undefined, receipt: ExecutionCapacityRecoveryReceipt | undefined,
  disposition: 'cancel' | 'suspend', exact?: { expectedOwnerEpoch: string | undefined }): boolean {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (!record || (expectedToken !== undefined && (record.token ?? null) !== expectedToken)) return false;
    // Tokenless close has no recovery receipt. Its owner expectation must still
    // be checked in THIS write transaction, not only by an earlier point read.
    if (exact && record.ownerEpoch !== exact.expectedOwnerEpoch) return false;
    const sessionStatus = rows.get(sessionId)?.status;
    // A concurrent human close owns cancellation. Its retiring worker still
    // has to release this exact slot when exit arrives; never turn that close
    // into recoverable work, or act on a missing row / workflow subject.
    if (disposition === 'suspend' && ((sessionStatus !== 'active' && sessionStatus !== 'closed')
      || record.subject?.kind === 'v3_attempt' || !receipt)) return false;
    if (record.subject?.kind === 'v3_attempt' && (!receipt || !record.stopProof)) return false;
    if (receipt && (!record.token || !recoveryReceiptMatches(record, receipt, rows.get(sessionId)))) return false;
    if (!receipt && (record.recoveryFence || record.spawnAttempted || record.inFlight.some(input => input.state !== 'prepared'))) {
      // A teardown declaration without an exact proof cannot keep scheduling
      // old-owner work. Quarantine it; retaining the token is not a stop proof.
      if (record.token) {
        record.ownerEpoch = randomUUID();
        record.recoveryFence = { bootId: record.bootId ?? '', backendKey: '' };
        record.phase = 'reconciliation_required';
        record.reason = 'teardown_exact_receipt_required';
        publish(rows, record);
      }
      return false;
    }
    if (record.workerGeneration !== generation) return false;
    const wasHeld = record.token !== undefined;
    if (disposition === 'suspend' && sessionStatus === 'active') {
      record.token = undefined;
      record.backgroundTasks = 0;
      record.lastDeliveredAt = undefined;
      record.warmContinuation = undefined;
      suppressPendingQueueNotice(record);
      const unresolved = record.inFlight.length > 0 || record.pending.length > 0;
      record.phase = unresolved ? 'reconciliation_required' : 'idle';
      record.reason = unresolved ? 'suspended_input_outcome_unknown' : undefined;
      publish(rows, record);
      return wasHeld;
    }
    const teardownAt = Date.now();
    // Only `prepared` (never reached IPC dispatch) is a provable pre-dispatch
    // cancel eligible for the strict async terminal outbox. `attempted/submitted`
    // already reached a worker: preserve native completion / dispatch-unknown
    // recovery instead of sealing it as a non-overridable turn_terminal.
    appendExecutionCapacityHistory(record, [...record.inFlight, ...record.pending].map(input => ({
      ...input, state: 'terminal' as const, outcome: 'cancelled' as const,
      terminalReason: 'execution_teardown_confirmed', terminalAt: teardownAt,
      terminalPreDispatch: input.state === 'prepared',
    })));
    record.inFlight = [];
    record.pending = [];
    record.token = undefined;
    // Authoritative teardown proves background execution has stopped too.
    // Record that proof so tokenless closed records can eventually expire.
    record.backgroundTasks = 0;
    record.detachedBackgroundTasks = undefined;
    record.lastDeliveredAt = undefined;
    record.warmContinuation = undefined;
    suppressCancelledQueueNotices(record, 'teardown');
    record.phase = 'cancelled';
    record.reason = 'execution_teardown_confirmed';
    publish(rows, record);
    return wasHeld;
  });
}

/** Exact-token/owner-epoch durable transitions shared by every v3 producer. */
export function transitionExecutionCapacitySubject(grant: ExecutionCapacityGrant, event: 'create' | 'bind' | 'spawn' | 'init' | 'input' | 'native' | 'main' | 'closed' | 'complete' | 'fail' | 'reconcile', detail?: string): boolean {
  return mutateExecutionCapacity(grant.receiverBot, (state, rows) => {
    const record = state.records[grant.subjectId];
    if (!record || record.subject?.kind !== 'v3_attempt' || record.token !== grant.token || record.ownerEpoch !== grant.ownerEpoch
      || !record.inFlight.some(input => input.id === grant.requestId)) throw new Error('execution subject reservation changed');
    const launchOp = event === 'create' || event === 'bind' || event === 'spawn' || event === 'init' || event === 'input';
    const executionPrefix = !!record.spawnAttempted
      || record.inFlight.some(input => input.state === 'attempted' || input.state === 'submitted');
    if (record.phase === 'reconciliation_required' && executionPrefix && launchOp) {
      throw new Error('execution subject requires reconciliation before launch');
    }
    const resumeWithoutPrefix = record.phase === 'reconciliation_required' && !executionPrefix && launchOp;
    const publishTransition = (): void => {
      // Normalize only the pre-check unexecuted classification, after a launch op
      // succeeds. Its new spawn prefix must never make the following init self-seal.
      if (resumeWithoutPrefix && record.phase === 'reconciliation_required') {
        record.phase = 'reserved'; record.reason = undefined;
      }
      publish(rows, record);
    };
    const stage = record.launchStage;
    if (event === 'create') {
      if (stage !== 'planned' && stage !== 'create_intent') throw new Error('execution subject is not planned');
      record.launchStage = 'create_intent';
    } else if (event === 'bind') {
      if (stage === 'bound' && record.leaseIdentity === detail) { if (resumeWithoutPrefix) publishTransition(); return false; }
      if (stage !== 'create_intent' || !detail) throw new Error('execution subject cannot bind this lease');
      record.leaseIdentity = detail; record.launchStage = 'bound';
    } else if (event === 'spawn') {
      if (stage !== 'bound' || record.spawnAttempted) throw new Error('execution subject cannot spawn twice or before lease binding');
      record.launchStage = 'spawn_intent'; record.spawnAttempted = true;
    } else if (event === 'init' || event === 'input') {
      if (!record.leaseIdentity || !record.spawnAttempted || record.stopProof) throw new Error('execution subject cannot dispatch without a live bound lease');
      record.launchStage = event === 'init' ? 'init_intent' : 'input_intent';
      record.inFlight[0].state = 'attempted'; record.phase = 'executing';
    } else if (event === 'native') {
      if (!record.inFlight.some(input => input.state === 'attempted') || record.stopProof) return false;
      record.inFlight[0].state = 'submitted'; record.launchStage = 'native_accepted';
    } else if (event === 'main') {
      record.launchStage = 'main_terminal'; // Not an outer-stop proof, never release.
    } else if (event === 'closed') {
      record.stopProof = `${record.leaseIdentity ?? 'no_lease'}:${grant.ownerEpoch}:closed`; record.launchStage = 'outer_closed';
    } else if (event === 'reconcile') {
      if (detail !== 'restored_no_dispatch_requires_reconciliation') throw new Error('execution subject reconciliation reason unavailable');
      if (record.phase === 'reconciliation_required' && record.reason === detail) return false;
      record.phase = 'reconciliation_required'; record.reason = detail; // Classification only: retain every receipt/input/lease field.
    } else if (event === 'complete') {
      if (!record.stopProof || !detail) throw new Error('execution subject still lacks durable stop/terminal proof');
      record.terminalProof = detail;
      appendExecutionCapacityHistory(record, record.inFlight.map(input => ({ ...input, state: 'terminal' as const })));
      record.inFlight = []; record.pending = []; record.token = undefined; record.phase = 'idle'; record.launchStage = 'settled';
      publish(rows, record); return true;
    } else {
      if (record.spawnAttempted || record.leaseIdentity || record.inFlight.some(input => input.state !== 'prepared')) throw new Error('possible execution must drain before release');
      record.stopProof = `unexecuted:${createHash('sha256').update(JSON.stringify({ receiverBot: grant.receiverBot, subjectId: grant.subjectId, requestId: grant.requestId, token: grant.token, ownerEpoch: grant.ownerEpoch })).digest('hex')}`;
      appendExecutionCapacityHistory(record, record.inFlight.map(input => ({ ...input, outcome: 'not_started' as const })));
      record.inFlight = []; record.token = undefined; record.phase = 'rejected'; record.reason = detail;
    }
    publishTransition(); return false;
  });
}

/** Metadata-only query for every held or waiting execution subject, including
 * non-Session subjects. Never return exact input, attachments or native tokens. */
export function queryExecutionCapacity(botId: string, now = Date.now()) {
  return Object.values(readExecutionCapacityState(botId)?.records ?? {}).map(record => {
    const lastProgressAt = record.lastProgressAt ?? record.lastCompletedTurn?.completedAt ?? record.reservedAt;
    return {
      subject: record.subject ?? { kind: 'session' as const, receiverBot: botId, subjectId: record.sessionId },
      token: record.token, initiator: record.initiator,
      creator: record.creatorBirth ?? { kind: 'unattributed' as const, receiverBot: botId, reason: 'legacy_birth_missing' },
      phase: record.phase, queuePosition: record.queueNotice?.position, queuedAt: record.queuedAt,
      queueLane: record.phase === 'waiting_for_capacity'
        ? (record.warmContinuation ? 'warm' as const : 'standard' as const)
        : undefined,
      lastDeliveredAt: record.lastDeliveredAt,
      occupiedMs: record.token ? Math.max(0, now - (record.reservedAt ?? now)) : 0,
      lastProgressAt,
      silentMs: record.token && lastProgressAt !== undefined ? Math.max(0, now - lastProgressAt) : 0,
      backgroundTasks: record.backgroundTasks,
      detachedBackgroundTasks: record.detachedBackgroundTasks,
      lastCompletedTurn: record.lastCompletedTurn
        ? {
            turnId: record.lastCompletedTurn.turnId,
            dispatchAttempt: record.lastCompletedTurn.dispatchAttempt,
            status: record.lastCompletedTurn.status,
            completedAt: record.lastCompletedTurn.completedAt,
            finalDelivered: record.lastCompletedTurn.finalDelivered === true,
          }
        : undefined,
      heldReason: !record.token ? record.reason ?? record.phase
        : record.phase === 'reconciliation_required' ? record.reason ?? 'reconciliation_required'
        : record.inFlight.some(input => input.state === 'attempted') ? 'native_ack_unknown'
        : record.phase === 'reserved' ? 'startup_reservation'
        : record.inFlight.length ? 'main_execution'
        : record.backgroundTasks === undefined ? 'background_unconfirmed' : record.backgroundTasks > 0 ? 'background_execution' : 'settlement_pending',
    };
  });
}
export function summarizeExecutionCapacity(botId: string, now = Date.now(), staleThresholdMs = 30 * 60_000) {
  const subjects = queryExecutionCapacity(botId, now);
  let heldTotal = 0;
  let reserved = 0;
  let executingMain = 0;
  let postTerminalBackground = 0;
  let reconciliationHeld = 0;
  let waiting = 0;
  let waitingWarm = 0;
  let waitingStandard = 0;
  let detachedBackgroundSessions = 0;
  let detachedBackgroundTasksTotal = 0;
  let staleHeld = 0;
  for (const item of subjects) {
    if (item.phase === 'waiting_for_capacity') {
      waiting++;
      if (item.queueLane === 'warm') waitingWarm++;
      else waitingStandard++;
    }
    if ((item.detachedBackgroundTasks ?? 0) > 0 && !item.token) {
      detachedBackgroundSessions++;
      detachedBackgroundTasksTotal += item.detachedBackgroundTasks!;
    }
    if (!item.token) continue;
    heldTotal++;
    if (Number.isFinite(staleThresholdMs) && item.silentMs >= staleThresholdMs) staleHeld++;
    if (item.phase === 'reconciliation_required') reconciliationHeld++;
    else if (item.heldReason === 'startup_reservation') reserved++;
    else if (item.heldReason === 'main_execution' || item.heldReason === 'native_ack_unknown') executingMain++;
    else postTerminalBackground++;
  }
  return {
    heldTotal,
    reserved,
    executingMain,
    postTerminalBackground,
    reconciliationHeld,
    waiting,
    waitingWarm,
    waitingStandard,
    detachedBackgroundSessions,
    detachedBackgroundTasksTotal,
    staleHeld,
  };
}

/** Claim a one-shot native queue notification before any provider side effect.
 * UNKNOWN includes an interrupted/ACK-lost send and is never automatically retried. */
export function claimExecutionCapacityQueueNotice(botId: string, sessionId: string): (CapacityQueueNotice & { turnId: string; replyContext?: FrozenSessionReplyContext }) | undefined {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    if (record?.phase !== 'waiting_for_capacity' || record.queueNotice?.state !== 'pending') return undefined;
    const input = record.pending.find(request => request.id === record.queueNotice!.requestId);
    if (!input) return undefined;
    record.queueNotice.state = 'unknown';
    publish(rows, record);
    return { ...structuredClone(record.queueNotice), turnId: input.turnId, replyContext: structuredClone(input.replyContext) };
  });
}
export function finishExecutionCapacityQueueNotice(botId: string, sessionId: string, uuid: string, messageId: string): void {
  mutateExecutionCapacity(botId, (state, rows) => {
    const record = state.records[sessionId];
    const notice = record?.queueNotice?.uuid === uuid ? record.queueNotice : record?.priorQueueNotices?.find(entry => entry.uuid === uuid);
    if (!record || notice?.state !== 'unknown') return;
    notice.state = messageId ? 'sent' : 'suppressed';
    notice.messageId = messageId || undefined;
    trimExecutionCapacityPriorNotices(record);
    publish(rows, record);
  });
}
