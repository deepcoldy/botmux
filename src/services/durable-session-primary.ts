import type { FailedTurnRecord, Session } from '../types.js';
import { sessionKey, storedRuntimeSessionAnchorId } from '../core/types.js';
import type {
  CommitControlOperationCanonicalResult,
  DurableCoordinationStore,
  DurableJson,
  DurableOutboxMessage,
  DurableSessionRecord,
  SessionLease,
} from './durable-coordination.js';
import type {
  DurableSessionFacade,
  DurableSessionFacadeWriteResult,
} from './durable-session-facade.js';
import type { DurableLarkMessageClaim } from './durable-inbox-shadow.js';
import type {
  DurableLarkSessionControlAction,
  DurableLarkSessionControlClaim,
} from './durable-lark-session-control.js';
import {
  durableLarkAdmissionReceipt,
  type DurableLarkAdmissionReceipt,
} from './durable-lark-admission.js';
import {
  isClearedRecoveredFailureReplay, matchesRemoteCheckpoint, ownersWithNewProviderCommit,
  providerOwnerCandidates, rememberRemoteCheckpoint,
} from './durable-primary-turn-admission.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';

export const DURABLE_PRIMARY_SESSION_VERSION = 1 as const;
export const DURABLE_PRIMARY_ADMISSION_LIMIT = 64 as const;
export const DURABLE_PRIMARY_CONTROL_LIMIT = 64 as const;

export interface DurablePrimarySessionAdmission {
  version: 1;
  type: 'botmux.lark.session-admission';
  eventId: string;
  partitionKey: string;
  larkAppId: string;
  messageId: string;
}

export interface DurablePrimarySessionProjection {
  version: typeof DURABLE_PRIMARY_SESSION_VERSION;
  type: 'botmux.session.primary';
  session: DurableJson;
  /** Latest admission, retained for backward-compatible readers. */
  admission: DurablePrimarySessionAdmission;
  /** Bounded oldest-to-newest admissions for turns that may finish out of order. */
  admissions: DurablePrimarySessionAdmission[];
  /** Latest completed lifecycle control, absent on pre-control records. */
  control?: DurablePrimarySessionControl;
  /** Bounded oldest-to-newest lifecycle controls. */
  controls?: DurablePrimarySessionControl[];
}

export interface DurablePrimarySessionControl {
  version: 1;
  type: 'botmux.lark.session-control-commit';
  operationId: string;
  larkAppId: string;
  action: DurableLarkSessionControlAction;
  sessionId: string;
  operatorOpenId: string;
  cardMessageId: string;
  source?: 'lark-command' | 'trusted-host';
  result: DurableJson;
}

export type DurableLarkSessionAdmissionResult =
  | {
      kind: 'committed';
      receipt: DurableLarkAdmissionReceipt;
      lease: SessionLease;
      record: DurableSessionRecord;
    }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

export type DurableLarkSessionCheckpointResult =
  | {
      kind: 'checkpointed';
      lease: SessionLease;
      record: DurableSessionRecord;
    }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

export type DurableLarkSessionControlCommitResult =
  | {
      kind: 'committed';
      lease: SessionLease;
      record: DurableSessionRecord;
    }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

export type DurableLarkActiveSessionClaimResult =
  | {
      kind: 'claimed';
      session: Session;
      lease: SessionLease;
      record: DurableSessionRecord;
    }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function boundedText(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${name} must contain bounded non-empty text`);
  }
  return normalized;
}

function cloneSession(session: Session): DurableJson {
  const encoded = JSON.stringify(session);
  if (encoded === undefined) throw new Error('durable primary Session is not JSON-serializable');
  return JSON.parse(encoded) as DurableJson;
}
function isValidSessionStatus(status: unknown): status is 'active' | 'closed' {
  return status === 'active' || status === 'closed';
}

function preserveContractCheckpoint(current: Session, next: Session): Session {
  if (current.sessionId !== next.sessionId || !current.sessionRuntimeContract) return next;
  const saved = current.sessionRuntimeContract;
  if ((next.sessionRuntimeContract?.session.revision ?? -1) >= saved.session.revision) return next;
  return { ...next, sessionRuntimeContract: saved, sessionContractRevision: saved.session.revision,
    sessionLifecycle: saved.session.lifecycle, status: saved.session.lifecycle === 'closed' ? 'closed' : 'active' };
}

function sameFailure(a: FailedTurnRecord, b: FailedTurnRecord): boolean {
  return a.turnId === b.turnId && a.failedAt === b.failedAt;
}

function newerFailure(incoming: FailedTurnRecord, saved: FailedTurnRecord): boolean {
  const after = Date.parse(incoming.failedAt);
  const before = Date.parse(saved.failedAt);
  return Number.isFinite(after) && Number.isFinite(before) && after > before;
}

function hasNewProviderCommit(current: Session, next: Session): boolean {
  const previous = new Set((current.durablePrimaryInputCommits ?? []).map(proof => proof.turnId));
  return (next.durablePrimaryInputCommits ?? []).some(proof => !previous.has(proof.turnId));
}

/** A rejected remote binding cannot introduce or resurrect orphan evidence.
 * A new provider commit may resolve this exact failure or report a newer
 * ordinary failure. An unproven omission must preserve the recovery marker. */
function failureOnRemoteConflict(
  saved: Session['lastFailedTurn'], incoming: Session['lastFailedTurn'], allowRecoveryResolution = false,
): Session['lastFailedTurn'] {
  if (incoming?.recoveredRemoteTurn) return saved;
  if (!saved) return incoming;
  if (!incoming) return saved;
  if (sameFailure(incoming, saved)) {
    const failure = { ...saved };
    if (allowRecoveryResolution && saved.recoveredRemoteTurn) delete failure.recoveredRemoteTurn;
    // A repeated stale admission is not a refund receipt. Keep the stored
    // retry payload and only advance its cooldown on a later stamped attempt.
    if (incoming.lastRetryAt && Number.isFinite(Date.parse(incoming.lastRetryAt))
      && incoming.retryCount >= saved.retryCount
      && (!saved.lastRetryAt || Date.parse(incoming.lastRetryAt) > Date.parse(saved.lastRetryAt))) {
      return { ...failure, retryCount: incoming.retryCount, lastRetryAt: incoming.lastRetryAt };
    }
    return failure;
  }
  return newerFailure(incoming, saved) ? incoming : saved;
}

/** An observed writer may update failure evidence, but stale retry metadata
 * must not roll back the accepted count or cooldown. */
function mergeObservedFailureRetry(saved: FailedTurnRecord, incoming: FailedTurnRecord): FailedTurnRecord {
  if (incoming.lastRetryAt && Number.isFinite(Date.parse(incoming.lastRetryAt))
    && incoming.retryCount >= saved.retryCount
    && (!saved.lastRetryAt || Date.parse(incoming.lastRetryAt) > Date.parse(saved.lastRetryAt))) {
    return incoming;
  }
  const merged = { ...incoming, retryCount: saved.retryCount };
  if (saved.lastRetryAt) merged.lastRetryAt = saved.lastRetryAt;
  else delete merged.lastRetryAt;
  return merged;
}

function mergeSameGenerationFailure(current: Session, next: Session, live: Session): Session['lastFailedTurn'] {
  const saved = current.lastFailedTurn;
  const incoming = next.lastFailedTurn;
  if (saved && incoming && !sameFailure(saved, incoming)) {
    return newerFailure(incoming, saved) ? incoming : saved;
  }
  if (!matchesRemoteCheckpoint(live, current, 'lastFailedTurn')) {
    return saved ? failureOnRemoteConflict(saved, incoming, hasNewProviderCommit(current, next)) : saved;
  }
  if (incoming?.recoveredRemoteTurn && !saved?.recoveredRemoteTurn
    && isClearedRecoveredFailureReplay(live, current, incoming)) {
    return saved;
  }
  if (!saved || !incoming) return incoming;
  return mergeObservedFailureRetry(saved, incoming);
}

// A worker can bind an id for the first time in the current generation.
// A replacement or explicit retirement must advance the generation.
function conflictsWithRemoteBinding(current: Session, next: Session): boolean {
  const prior = current.remoteBackendState;
  const incoming = next.remoteBackendState;
  return !!prior?.remoteSessionId && incoming?.generation === prior.generation
    && incoming.remoteSessionId !== prior.remoteSessionId;
}

function preserveRemoteBackendLineage(
  current: Session, next: Session, live: Session, ownerCandidates?: ReadonlySet<string>,
): Session {
  if (current.sessionId !== next.sessionId || !current.remoteBackendState) return next;
  const prior = current.remoteBackendState.generation;
  if (typeof prior !== 'number' || !Number.isFinite(prior)) return next;
  const incoming = next.remoteBackendState;
  if (incoming && Number.isSafeInteger(incoming.generation) && incoming.generation >= 0
    && incoming.generation >= prior && !conflictsWithRemoteBinding(current, next)) {
    if (incoming.generation > prior || incoming.remoteSessionId !== current.remoteBackendState.remoteSessionId) return next;

    // A matching binding allows metadata updates, but does not order the
    // provider's independent reports. Advance only fields whose baseline is
    // still current. New provider commits and stamped failures stand alone.
    let owners = ownersWithNewProviderCommit(current, next, ownerCandidates);
    if (owners && next.activeTurnOwners && matchesRemoteCheckpoint(live, current, 'activeTurnOwners')) {
      // A local terminal may retire an owner. A list alone cannot revive one.
      const retained = new Set(next.activeTurnOwners.map(owner => owner.turnId));
      owners = owners.filter(owner => retained.has(owner.turnId));
    }
    const lastFailedTurn = mergeSameGenerationFailure(current, next, live);
    return {
      ...next,
      remoteRunnerUsage: next.remoteRunnerUsage?.generation === prior && matchesRemoteCheckpoint(live, current, 'remoteRunnerUsage')
        ? next.remoteRunnerUsage : current.remoteRunnerUsage,
      openTodos: matchesRemoteCheckpoint(live, current, 'openTodos') && (next.openTodos || current.openTodos?.remaining === 0)
        ? next.openTodos : current.openTodos,
      activeTurnOwners: owners,
      lastFailedTurn,
    };
  }
  // Keep the same remote-owned fields together as commitDurableLarkRemoteSnapshot.
  // Missing values on either side matter: an old snapshot must neither erase
  // current recovery data nor resurrect a turn the current owner has cleared.
  return {
    ...next,
    remoteBackendState: current.remoteBackendState,
    remoteRunnerUsage: current.remoteRunnerUsage,
    openTodos: current.openTodos,
    activeTurnOwners: ownersWithNewProviderCommit(current, next, ownerCandidates),
    lastFailedTurn: failureOnRemoteConflict(current.lastFailedTurn, next.lastFailedTurn, hasNewProviderCommit(current, next)),
  };
}

/** Full local snapshots can lag both independently committed checkpoints.
 * Retiring a remote session advances its generation, so its cleared state wins. */
function preserveSessionCheckpoints(
  current: Session, next: Session, live: Session, ownerCandidates?: ReadonlySet<string>,
): Session {
  const merged = preserveRemoteBackendLineage(current, preserveContractCheckpoint(current, next), live, ownerCandidates);
  rememberRemoteCheckpoint(live, next, merged, current);
  return merged;
}

const claimedRemoteFields = [
  'remoteBackendState', 'remoteRunnerUsage', 'openTodos', 'activeTurnOwners', 'lastFailedTurn',
] as const;

/** Reconcile a still-materialized owner with its fenced re-claim before any new
 * worker report is written. Canonical progress replaces stale live fields, while
 * a still-matching baseline retains genuine reports made locally before claim. */
export function synchronizeClaimedRemoteSession(live: Session, claimed: Session): boolean {
  if (live.sessionId !== claimed.sessionId || live.larkAppId !== claimed.larkAppId) {
    throw new Error('claimed remote Session identity does not match the reused local owner');
  }
  const before = cloneSession(live) as unknown as Session;
  const merged = preserveSessionCheckpoints(claimed, before, live, providerOwnerCandidates(live, ''));
  let changed = false;
  for (const field of claimedRemoteFields) {
    if (canonicalJson(live[field] ?? null) === canonicalJson(merged[field] ?? null)) continue;
    changed = true;
    if (merged[field] === undefined) delete live[field];
    else live[field] = merged[field] as never;
  }
  // Transfer any detached clear into this object's replay evidence. The next
  // fenced read still contains claimed, so retain that exact canonical baseline
  // while merged may also carry genuine local progress made before the claim.
  rememberRemoteCheckpoint(live, merged, merged, before);
  rememberRemoteCheckpoint(live, claimed);
  return changed;
}

const DURABLE_PRIMARY_INPUT_COMMIT_LIMIT = 64;

function mergeDurablePrimaryInputCommits(canonicalSession: Session, nextSession: Session): {
  session: Session;
  committedTurnIds: ReadonlySet<string>;
} {
  const commits: NonNullable<Session['durablePrimaryInputCommits']> = [];
  const committedTurnIds = new Set<string>();
  // Canonical proof wins a duplicate turnId: local appendDurablePrimaryInputCommit
  // also treats an existing provider-commit proof as immutable.
  for (const proof of [
    ...(canonicalSession.durablePrimaryInputCommits ?? []),
    ...(nextSession.durablePrimaryInputCommits ?? []),
  ]) {
    if (committedTurnIds.has(proof.turnId)) continue;
    committedTurnIds.add(proof.turnId);
    commits.push(proof);
  }
  const retained = commits.slice(-DURABLE_PRIMARY_INPUT_COMMIT_LIMIT);
  return {
    session: retained.length > 0
      ? { ...nextSession, durablePrimaryInputCommits: retained }
      : nextSession,
    committedTurnIds,
  };
}

function mergeEffortTaskConfirmations(canonicalSession: Session, nextSession: Session): Session {
  const { session: sessionWithCommits, committedTurnIds } = mergeDurablePrimaryInputCommits(
    canonicalSession,
    nextSession,
  );
  const canonicalItems = canonicalSession.codexEffortTaskConfirmations ?? [];
  const nextItems = nextSession.codexEffortTaskConfirmations ?? [];
  if (canonicalItems.length === 0 && nextItems.length === 0) return sessionWithCommits;
  const confirmations = [...canonicalItems];
  for (const item of nextItems) {
    const index = confirmations.findIndex(saved => saved.messageId === item.messageId);
    const canonical = confirmations[index];
    if (canonical && canonical.inputHash !== item.inputHash) {
      throw new Error('canonical effort task identity changed');
    }
    if (index < 0) confirmations.push(item);
    else confirmations[index] = canonical?.terminal ? { ...item, terminal: canonical.terminal } : item;
  }
  // A provider commit is stronger than the capacity-only confirmation metadata.
  // Materialize its terminal state before either history is bounded so a pruned
  // proof can never leave the same confirmation looking unsubmitted.
  const completed = confirmations.map(item => !item.terminal && committedTurnIds.has(item.messageId)
    ? { ...item, terminal: 'admitted' as const }
    : item);
  const pending = completed.filter(item => !item.terminal && !committedTurnIds.has(item.messageId));
  if (pending.length > 64) throw new Error('canonical pending effort task capacity is exhausted');
  const terminal = completed.filter(item => !pending.includes(item));
  const retained = [...(pending.length < 64 ? terminal.slice(-(64 - pending.length)) : []), ...pending];
  if (retained.length > 0) {
    return { ...sessionWithCommits, codexEffortTaskConfirmations: retained };
  }
  if (sessionWithCommits.codexEffortTaskConfirmations !== undefined) {
    const { codexEffortTaskConfirmations: _removed, ...rest } = sessionWithCommits;
    return rest;
  }
  return sessionWithCommits;
}

function settleCurrentAdmissionConfirmation(session: Session, messageId: string): Session {
  const confirmations = session.codexEffortTaskConfirmations;
  if (!confirmations?.some(item => item.messageId === messageId && !item.terminal)) return session;
  return {
    ...session,
    codexEffortTaskConfirmations: confirmations.map(item => item.messageId === messageId && !item.terminal
      ? { ...item, terminal: 'admitted' as const }
      : item),
  };
}

function synchronizeMergedEffortState(
  target: Session,
  persisted: Session,
  initialCommitTurnIds: ReadonlySet<string>,
): void {
  if (persisted.codexEffortTaskConfirmations !== undefined) {
    target.codexEffortTaskConfirmations = persisted.codexEffortTaskConfirmations;
  } else if (target.codexEffortTaskConfirmations !== undefined) {
    delete target.codexEffortTaskConfirmations;
  }
  const commits = [...(persisted.durablePrimaryInputCommits ?? [])];
  const persistedTurnIds = new Set(commits.map(proof => proof.turnId));
  // The provider may report a commit after the projection was frozen but before
  // this write resolves. Preserve only those late proofs; do not resurrect the
  // caller's older entries that canonical retention deliberately pruned.
  for (const proof of target.durablePrimaryInputCommits ?? []) {
    if (initialCommitTurnIds.has(proof.turnId) || persistedTurnIds.has(proof.turnId)) continue;
    persistedTurnIds.add(proof.turnId);
    commits.push(proof);
  }
  const retained = commits.slice(-DURABLE_PRIMARY_INPUT_COMMIT_LIMIT);
  if (retained.length > 0) {
    target.durablePrimaryInputCommits = retained;
  } else if (target.durablePrimaryInputCommits !== undefined) {
    delete target.durablePrimaryInputCommits;
  }
}

async function releaseObsoleteSessionLease(
  facade: DurableSessionFacade,
  key: string,
  sessionId: string,
  canonicalRevision: number | null,
): Promise<void> {
  await facade.releaseLease(key, (lastCommittedSessionId, observedRevision) =>
    // No successful primary write on this lane means a newly acquired lease,
    // never a successor admitted by this facade. The observed revision binds
    // cleanup to this operation: any later committed lifecycle, including a
    // same-sessionId resume, makes the old release a no-op.
    (lastCommittedSessionId === undefined || lastCommittedSessionId === sessionId)
      && observedRevision !== undefined
      && observedRevision === canonicalRevision,
  ).catch(() => undefined);
}

function sameAdmission(
  left: DurablePrimarySessionAdmission,
  right: DurablePrimarySessionAdmission,
): boolean {
  return left.eventId === right.eventId
    && left.partitionKey === right.partitionKey
    && left.larkAppId === right.larkAppId
    && left.messageId === right.messageId;
}

function sameControl(
  left: DurablePrimarySessionControl,
  right: DurablePrimarySessionControl,
): boolean {
  return left.operationId === right.operationId
    && left.larkAppId === right.larkAppId
    && left.action === right.action
    && left.sessionId === right.sessionId
    && left.operatorOpenId === right.operatorOpenId
    && left.cardMessageId === right.cardMessageId
    && left.source === right.source
    && canonicalJson(left.result) === canonicalJson(right.result);
}

function parseAdmission(
  raw: Record<string, unknown>,
  recordSessionKey: string,
): DurablePrimarySessionAdmission {
  if (raw.version !== 1 || raw.type !== 'botmux.lark.session-admission') {
    throw new Error(`durable primary Session ${recordSessionKey} has an invalid admission`);
  }
  const admission: DurablePrimarySessionAdmission = {
    version: 1,
    type: 'botmux.lark.session-admission',
    eventId: boundedText(raw.eventId, 'durable admission eventId', 1_024),
    partitionKey: boundedText(raw.partitionKey, 'durable admission partitionKey', 1_024),
    larkAppId: boundedText(raw.larkAppId, 'durable admission larkAppId', 256),
    messageId: boundedText(raw.messageId, 'durable admission messageId', 256),
  };
  const receiveEventId = `im.message.receive_v1:${admission.larkAppId}:${admission.messageId}`;
  const updatedEventPrefix = `im.message.updated_v1:${admission.larkAppId}:`;
  if ((admission.eventId !== receiveEventId
        && (!admission.eventId.startsWith(updatedEventPrefix)
          || admission.eventId.length === updatedEventPrefix.length))
      || !admission.partitionKey.startsWith(`lark-message-routing:${admission.larkAppId}:`)) {
    throw new Error(`durable primary Session ${recordSessionKey} has a mismatched admission identity`);
  }
  return admission;
}

function parseControl(
  raw: Record<string, unknown>,
  recordSessionKey: string,
): DurablePrimarySessionControl {
  if (raw.version !== 1 || raw.type !== 'botmux.lark.session-control-commit') {
    throw new Error(`durable primary Session ${recordSessionKey} has an invalid control commit`);
  }
  const action = raw.action;
  if (action !== 'close' && action !== 'resume' && action !== 'toggle_display'
      && action !== 'handoff' && action !== 'terminalize_orphan') {
    throw new Error(`durable primary Session ${recordSessionKey} has an invalid control action`);
  }
  const result = raw.result;
  if (JSON.stringify(result) === undefined) {
    throw new Error(`durable primary Session ${recordSessionKey} has an invalid control result`);
  }
  return {
    version: 1,
    type: 'botmux.lark.session-control-commit',
    operationId: boundedText(raw.operationId, 'durable control operationId', 1_024),
    larkAppId: boundedText(raw.larkAppId, 'durable control larkAppId', 256),
    action,
    sessionId: boundedText(raw.sessionId, 'durable control sessionId', 256),
    operatorOpenId: boundedText(raw.operatorOpenId, 'durable control operatorOpenId', 256),
    cardMessageId: boundedText(raw.cardMessageId, 'durable control cardMessageId', 256),
    ...(raw.source === 'lark-command' || raw.source === 'trusted-host'
      ? { source: raw.source }
      : {}),
    result: JSON.parse(JSON.stringify(result)) as DurableJson,
  };
}

function primarySessionIdentity(session: Session, expectedAppId?: string): {
  sessionKey: string;
  larkAppId: string;
} {
  const sessionId = boundedText(session.sessionId, 'durable primary sessionId', 256);
  if (session.sessionId !== sessionId) {
    throw new Error('durable primary sessionId must not contain leading or trailing whitespace');
  }
  const larkAppId = boundedText(session.larkAppId, 'durable primary larkAppId', 256);
  if (session.larkAppId !== larkAppId) {
    throw new Error('durable primary larkAppId must not contain leading or trailing whitespace');
  }
  if (expectedAppId && larkAppId !== expectedAppId) {
    throw new Error('durable primary Session does not belong to the inbox application');
  }
  const anchorId = boundedText(storedRuntimeSessionAnchorId(session), 'durable primary anchorId', 512);
  return { sessionKey: sessionKey(anchorId, larkAppId), larkAppId };
}

export function durablePrimarySessionProjection(
  session: Session,
  message: DurableLarkMessageClaim,
): { sessionKey: string; value: DurableJson } {
  const identity = primarySessionIdentity(session, message.larkAppId);
  if (!isValidSessionStatus(session.status)) {
    throw new Error(`durable primary Session ${identity.sessionKey} has an invalid status`);
  }
  const admission = parseAdmission({
    version: 1,
    type: 'botmux.lark.session-admission',
    eventId: message.eventId,
    partitionKey: message.partitionKey,
    larkAppId: identity.larkAppId,
    messageId: message.messageId,
  }, identity.sessionKey);
  const value: DurablePrimarySessionProjection = {
    version: DURABLE_PRIMARY_SESSION_VERSION,
    type: 'botmux.session.primary',
    session: cloneSession(session),
    admission,
    admissions: [admission],
  };
  return { sessionKey: identity.sessionKey, value: value as unknown as DurableJson };
}

/** The canonical Session behind a primary key, or undefined when there is none.
 * A shadow row left at the same key from before a controlled switch to primary
 * mode counts as none, exactly as admission treats it (see
 * mergePrimaryProjection); a malformed primary envelope still throws. */
export function canonicalPrimarySession(record: DurableSessionRecord | undefined): Session | undefined {
  if (!record || object(record.value)?.type !== 'botmux.session.primary') return undefined;
  return parseDurablePrimarySessionRecord(record).session;
}

/** Parse a full primary snapshot for failover restore and validate its routing key. */
export function parseDurablePrimarySessionRecord(record: DurableSessionRecord): {
  session: Session;
  admission: DurablePrimarySessionAdmission;
  admissions: DurablePrimarySessionAdmission[];
  controls: DurablePrimarySessionControl[];
} {
  const value = object(record.value);
  const rawSession = object(value?.session);
  const rawAdmission = object(value?.admission);
  if (value?.version !== DURABLE_PRIMARY_SESSION_VERSION
      || value.type !== 'botmux.session.primary'
      || !rawSession
      || !rawAdmission) {
    throw new Error(`durable primary Session ${record.sessionKey} has an invalid envelope`);
  }
  const session = rawSession as unknown as Session;
  const identity = primarySessionIdentity(session);
  if (!isValidSessionStatus(session.status)) {
    throw new Error(`durable primary Session ${record.sessionKey} has an invalid status`);
  }
  const admission = parseAdmission(rawAdmission, record.sessionKey);
  const rawAdmissions = value.admissions;
  if (rawAdmissions !== undefined
      && (!Array.isArray(rawAdmissions)
        || rawAdmissions.length < 1
        || rawAdmissions.length > DURABLE_PRIMARY_ADMISSION_LIMIT)) {
    throw new Error(`durable primary Session ${record.sessionKey} has an invalid admission history`);
  }
  const admissions = rawAdmissions === undefined
    ? [admission]
    : rawAdmissions.map(raw => {
      const entry = object(raw);
      if (!entry) {
        throw new Error(`durable primary Session ${record.sessionKey} has an invalid admission history`);
      }
      return parseAdmission(entry, record.sessionKey);
    });
  const uniqueMessageIds = new Set(admissions.map(entry => entry.messageId));
  const rawControls = value.controls ?? (value.control === undefined ? [] : [value.control]);
  if (!Array.isArray(rawControls) || rawControls.length > DURABLE_PRIMARY_CONTROL_LIMIT) {
    throw new Error(`durable primary Session ${record.sessionKey} has an invalid control history`);
  }
  const controls = rawControls.map(raw => {
    const entry = object(raw);
    if (!entry) {
      throw new Error(`durable primary Session ${record.sessionKey} has an invalid control history`);
    }
    return parseControl(entry, record.sessionKey);
  });
  const control = value.control === undefined ? undefined : parseControl(
    object(value.control) ?? {},
    record.sessionKey,
  );
  if (uniqueMessageIds.size !== admissions.length
      || !sameAdmission(admissions.at(-1)!, admission)
      || new Set(controls.map(entry => entry.operationId)).size !== controls.length
      || (controls.length > 0 && !control)
      || (!!control && (controls.length === 0 || !sameControl(controls.at(-1)!, control)))
      || admissions.some(entry => entry.larkAppId !== identity.larkAppId)
      || controls.some(entry => (
        entry.larkAppId !== identity.larkAppId || entry.sessionId !== session.sessionId
      ))
      || identity.sessionKey !== record.sessionKey
      || identity.larkAppId !== admission.larkAppId) {
    throw new Error(`durable primary Session ${record.sessionKey} has a mismatched routing identity`);
  }
  return { session, admission, admissions, controls };
}

/**
 * Project a storage page for read-only management views. A single malformed
 * legacy/corrupt primary row must remain quarantined instead of taking the
 * whole Dashboard offline; mutation paths still use the strict parser above
 * and therefore continue to fail closed for that row.
 */
export function listValidDurablePrimarySessions(
  records: readonly DurableSessionRecord[],
  larkAppId: string,
  onInvalid?: (record: DurableSessionRecord, error: unknown) => void,
): Session[] {
  const sessions: Session[] = [];
  for (const record of records) {
    const value = object(record.value);
    if (value?.type !== 'botmux.session.primary') continue;
    try {
      const session = parseDurablePrimarySessionRecord(record).session;
      if (session.larkAppId === larkAppId) sessions.push(session);
    } catch (error) {
      onInvalid?.(record, error);
    }
  }
  return sessions;
}

function mergePrimaryProjection(
  current: DurableSessionRecord | undefined,
  next: DurablePrimarySessionProjection,
  ownerCandidates: ReadonlySet<string>,
  live: Session,
): DurableJson {
  let previousAdmissions: DurablePrimarySessionAdmission[] = [];
  let previousControls: DurablePrimarySessionControl[] = [];
  if (current) {
    const currentValue = object(current.value);
    // A shadow snapshot may exist during a controlled switch to primary mode.
    // Only primary envelopes contribute admission history; malformed primary
    // envelopes remain fail-closed instead of being silently replaced.
    if (currentValue?.type === 'botmux.session.primary') {
      const parsed = parseDurablePrimarySessionRecord(current);
      const nextSession = object(next.session) as unknown as Session | undefined;
      if (!nextSession) {
        throw new Error(`durable primary Session ${current.sessionKey} has an invalid next snapshot`);
      }
      if (parsed.session.sessionId === nextSession.sessionId) {
        const mergedSession = preserveSessionCheckpoints(
          parsed.session,
          mergeEffortTaskConfirmations(parsed.session, nextSession),
          live, ownerCandidates,
        );
        const admittedSession = settleCurrentAdmissionConfirmation(
          mergedSession,
          next.admission.messageId,
        );
        next = { ...next, session: cloneSession(admittedSession) };
        previousAdmissions = parsed.admissions;
        previousControls = parsed.controls;
      } else if (parsed.session.status !== 'closed') {
        throw new Error(
          `durable primary active canonical Session ${current.sessionKey} cannot be replaced`,
        );
      }
      // A deliberately closed Session may be followed by a brand-new logical
      // Session at the same conversation anchor. Its admission/control history
      // belongs to the retired sessionId and must not leak into the successor.
    }
  }
  if (previousAdmissions.length === 0) rememberRemoteCheckpoint(live, next.session as unknown as Session);
  const admissions = [
    ...previousAdmissions.filter(entry => entry.messageId !== next.admission.messageId),
    next.admission,
  ].slice(-DURABLE_PRIMARY_ADMISSION_LIMIT);
  return {
    ...next,
    admissions,
    ...(previousControls.length > 0
      ? { control: previousControls.at(-1), controls: previousControls }
      : {}),
  } as unknown as DurableJson;
}

/**
 * Hand a closed canonical row to a same-anchor successor that reaches the lane
 * before any inbound admission. mergePrimaryProjection already lets a brand-new
 * logical Session follow a deliberately closed one at the same anchor, but only
 * once a message is admitted for it. The /repo switch closes the predecessor
 * and forks the replacement from a command or card path that never admits a
 * message, so the replacement's first contract checkpoint is the earliest
 * write that can claim the row. Returns undefined, so the caller keeps failing
 * closed, unless the current row is the exact closed predecessor recorded at
 * creation and the successor itself is active. Acquiring a new lease after a
 * pause does not authorize replacing a later session, even if it is now closed.
 *
 * The predecessor's control history is bound to its sessionId and is dropped.
 * The envelope requires an admission, so the predecessor's latest one stays as
 * the only entry: it names a message this anchor already admitted under the
 * predecessor, so no successor turn resolves output through it, and the
 * successor's first admission appends its own.
 */
export function successorPrimarySessionValue(
  current: DurableSessionRecord | undefined,
  successor: Session,
): DurableJson | undefined {
  const value = object(current?.value);
  const predecessor = object(value?.session);
  const proof = object(successor.durablePrimaryPredecessor);
  // Screen before the strict parse: a row that is not a closed predecessor is
  // rejected by the caller exactly as before, whatever else is wrong with it.
  if (!current
      || value?.type !== 'botmux.session.primary'
      || predecessor?.status !== 'closed'
      || !proof
      || typeof predecessor.sessionId !== 'string'
      || typeof proof.sessionId !== 'string'
      || predecessor.sessionId !== proof.sessionId
      || typeof proof.contractRevision !== 'number'
      || !Number.isSafeInteger(proof.contractRevision) || proof.contractRevision < 0
      || predecessor.sessionId === successor.sessionId
      || successor.status !== 'active'
      || successor.sessionRuntimeContract?.session.lifecycle === 'closed') {
    return undefined;
  }
  const parsed = parseDurablePrimarySessionRecord(current);
  // A resumed and closed-again predecessor has the same id but belongs to a
  // later lifecycle; an old candidate must not inherit that new close.
  if ((parsed.session.sessionRuntimeContract?.session.revision ?? 0) !== proof.contractRevision) return undefined;
  if (primarySessionIdentity(successor, parsed.session.larkAppId).sessionKey !== current.sessionKey) {
    throw new Error(`durable primary successor Session does not belong to ${current.sessionKey}`);
  }
  const next: DurablePrimarySessionProjection = {
    version: DURABLE_PRIMARY_SESSION_VERSION,
    type: 'botmux.session.primary',
    session: cloneSession(successor),
    admission: parsed.admission,
    admissions: [parsed.admission],
  };
  return next as unknown as DurableJson;
}

interface DurableControlSnapshotInput {
  control: DurableLarkSessionControlClaim;
  session: Session;
  result: DurableJson;
}

function durableControlCommitValue(
  current: DurableSessionRecord,
  input: DurableControlSnapshotInput, live = input.session,
): DurableJson {
  const identity = primarySessionIdentity(input.session, input.control.larkAppId);
  if (!isValidSessionStatus(input.session.status)) {
    throw new Error(`durable control Session ${identity.sessionKey} has an invalid status`);
  }
  if (input.session.sessionId !== input.control.sessionId) {
    throw new Error('durable control Session id does not match the canonical snapshot');
  }
  const parsed = parseDurablePrimarySessionRecord(current);
  if (identity.sessionKey !== current.sessionKey) {
    throw new Error('durable control Session key does not match the canonical snapshot');
  }
  if (parsed.session.sessionId !== input.session.sessionId) {
    throw new Error('durable control canonical Session was replaced');
  }
  const control = parseControl({
    version: 1,
    type: 'botmux.lark.session-control-commit',
    operationId: input.control.operationId,
    larkAppId: identity.larkAppId,
    action: input.control.action,
    sessionId: input.control.sessionId,
    operatorOpenId: input.control.operatorOpenId,
    cardMessageId: input.control.cardMessageId,
    ...(input.control.source === 'lark-command' || input.control.source === 'trusted-host'
      ? { source: input.control.source }
      : {}),
    result: input.result,
  }, current.sessionKey);
  const existing = parsed.controls.find(entry => entry.operationId === control.operationId);
  const controls = existing
    ? parsed.controls.map(entry => entry.operationId === control.operationId ? control : entry)
    : [...parsed.controls, control].slice(-DURABLE_PRIMARY_CONTROL_LIMIT);
  const next: DurablePrimarySessionProjection = {
    version: DURABLE_PRIMARY_SESSION_VERSION,
    type: 'botmux.session.primary',
    session: cloneSession(preserveSessionCheckpoints(parsed.session, input.session, live)),
    admission: parsed.admission,
    admissions: parsed.admissions,
    control: existing && parsed.controls.at(-1)?.operationId !== control.operationId
      ? parsed.controls.at(-1)!
      : control,
    controls,
  };
  return next as unknown as DurableJson;
}

/** Commit one completed control result and the resulting full Session snapshot. */
export async function commitDurableLarkSessionControl(input: {
  facade: DurableSessionFacade;
  control: DurableLarkSessionControlClaim;
  session: Session;
  result: DurableJson;
}): Promise<DurableLarkSessionControlCommitResult> {
  const identity = primarySessionIdentity(input.session, input.control.larkAppId);
  const session = cloneSession(input.session) as unknown as Session;
  const written = await input.facade.writeExactFromCurrent(identity.sessionKey, current => {
    if (!current) throw new Error('durable control canonical Session is missing');
    return durableControlCommitValue(current, { ...input, session }, input.session);
  });
  if (written.kind !== 'written' && written.kind !== 'unchanged') return written;
  if (written.coalescedCount !== 1) {
    throw new Error('durable control canonical Session commit was unexpectedly coalesced');
  }
  return { kind: 'committed', lease: written.lease, record: written.record };
}

/** Close-only atomic path: canonical value, permanent operation proof and output
 * share one store transaction. The caller re-reads `current` after resolving all
 * lifecycle/supersession decisions; expectedRevision closes that last TOCTOU. */
export async function commitDurableLarkSessionControlAtomic(input: DurableControlSnapshotInput & {
  store: DurableCoordinationStore;
  lease: SessionLease;
  current: DurableSessionRecord;
  outbox: DurableOutboxMessage[];
}): Promise<CommitControlOperationCanonicalResult> {
  if (!input.store.commitControlOperationCanonical) {
    throw new Error('durable control canonical atomic commit is unavailable');
  }
  if (input.lease.sessionKey !== input.current.sessionKey) {
    throw new Error('durable control lease sessionKey does not match the canonical snapshot');
  }
  if (!Number.isSafeInteger(input.lease.epoch) || input.lease.epoch < 1) {
    throw new Error('durable control lease epoch must be a positive safe integer');
  }
  if (!Number.isSafeInteger(input.current.revision) || input.current.revision < 1) {
    throw new Error('durable control canonical revision must be a positive safe integer');
  }
  const operationId = boundedText(input.control.operationId, 'durable control operationId', 1_024);
  const value = durableControlCommitValue(input.current, input);
  return input.store.commitControlOperationCanonical({
    lease: input.lease,
    operationId,
    expectedRevision: input.current.revision,
    value,
    outbox: input.outbox,
  });
}

class DurableRemoteSnapshotNotApplicable extends Error {
  constructor(
    message: string,
    readonly shouldReleaseLease: boolean,
    readonly canonicalRevision: number | null,
  ) {
    super(message);
  }
}

export type DurableLarkRemoteSnapshotResult =
  | { kind: 'committed'; record: DurableSessionRecord }
  | { kind: 'unchanged'; record: DurableSessionRecord }
  | { kind: 'not_applicable'; reason: string }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

/**
 * Commit this owner's remote backend lineage (`remoteBackendState`,
 * `remoteRunnerUsage`, `openTodos`, and `activeTurnOwners`) to the canonical
 * record before the route lease is released or handed off. Worker lineage
 * reports only reach the replica-local store; turn admissions and lifecycle
 * controls are the only canonical writers, so whoever takes the Session over
 * next would otherwise resume from a lagging generation. Every other canonical
 * field is preserved, and the lineage never moves backwards.
 */
export async function commitDurableLarkRemoteSnapshot(input: {
  facade: DurableSessionFacade;
  session: Session;
}): Promise<DurableLarkRemoteSnapshotResult> {
  if (input.session.status !== 'active') {
    return { kind: 'not_applicable', reason: 'local Session is not active' };
  }
  const identity = primarySessionIdentity(input.session);
  const local = cloneSession(input.session) as unknown as Session;
  if (local.remoteBackendState !== undefined) {
    const generation = local.remoteBackendState.generation;
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new Error('durable remote snapshot generation must be a non-negative safe integer');
    }
  }
  let written: DurableSessionFacadeWriteResult;
  try {
    written = await input.facade.writeExactFromCurrent(identity.sessionKey, current => {
      if (!current) {
        throw new DurableRemoteSnapshotNotApplicable('canonical Session is missing', true, null);
      }
      const parsed = parseDurablePrimarySessionRecord(current);
      if (parsed.session.sessionId !== input.session.sessionId) {
        throw new DurableRemoteSnapshotNotApplicable('canonical Session was replaced', true, current.revision);
      }
      if (parsed.session.status !== 'active') {
        throw new DurableRemoteSnapshotNotApplicable('canonical Session is not active', true, current.revision);
      }
      const prior = parsed.session.remoteBackendState?.generation;
      const next = local.remoteBackendState?.generation;
      if (typeof prior === 'number' && (typeof next !== 'number' || next < prior)) {
        throw new DurableRemoteSnapshotNotApplicable('local remote lineage is behind the canonical record', false, current.revision);
      }
      if (conflictsWithRemoteBinding(parsed.session, local)) {
        // Usage, todos and recovery data belong to the same remote session.
        throw new DurableRemoteSnapshotNotApplicable('remote session id changed without a new generation', false, current.revision);
      }
      const session: Session = { ...preserveContractCheckpoint(parsed.session, parsed.session) };
      if (local.remoteBackendState) session.remoteBackendState = local.remoteBackendState;
      if (local.remoteRunnerUsage) session.remoteRunnerUsage = local.remoteRunnerUsage;
      else delete session.remoteRunnerUsage;
      if (local.openTodos) session.openTodos = local.openTodos;
      else delete session.openTodos;
      const canonicalFailed = parsed.session.lastFailedTurn;
      const localFailed = local.lastFailedTurn;
      if (localFailed?.recoveredRemoteTurn) {
        if (!canonicalFailed || newerFailure(localFailed, canonicalFailed)
          || (canonicalFailed.recoveredRemoteTurn && sameFailure(localFailed, canonicalFailed))) {
          session.lastFailedTurn = localFailed;
        }
      } else if (canonicalFailed?.recoveredRemoteTurn) {
        // Propagate resolution of the exact recovered failure too, not only its
        // original assertion. A missing local record or a strictly newer/same
        // record from the authoritative owner clears the stale stranded marker;
        // an older or same-millisecond unrelated local record cannot overwrite
        // canonical evidence.
        if (!localFailed || sameFailure(localFailed, canonicalFailed) || newerFailure(localFailed, canonicalFailed)) {
          if (localFailed) session.lastFailedTurn = localFailed;
          else delete session.lastFailedTurn;
        }
      }
      if (local.activeTurnOwners !== undefined) {
        // The detached owner has the authoritative bounded list once it has
        // observed the ledger. Replacement, rather than union, removes terminal
        // turns; undefined preserves data from a mixed-version previous owner.
        if (local.activeTurnOwners.length > 0) session.activeTurnOwners = local.activeTurnOwners;
        else delete session.activeTurnOwners;
      }
      rememberRemoteCheckpoint(input.session, local, session, parsed.session);
      const projection: DurablePrimarySessionProjection = {
        version: DURABLE_PRIMARY_SESSION_VERSION,
        type: 'botmux.session.primary',
        session: session as unknown as DurableJson,
        admission: parsed.admission,
        admissions: parsed.admissions,
        ...(parsed.controls.length > 0
          ? { control: parsed.controls[parsed.controls.length - 1], controls: parsed.controls }
          : {}),
      };
      return projection as unknown as DurableJson;
    });
  } catch (error) {
    if (error instanceof DurableRemoteSnapshotNotApplicable) {
      if (error.shouldReleaseLease) {
        await releaseObsoleteSessionLease(
          input.facade,
          identity.sessionKey,
          input.session.sessionId,
          error.canonicalRevision,
        );
      }
      return { kind: 'not_applicable', reason: error.message };
    }
    throw error;
  }
  if (written.kind === 'written' || written.kind === 'unchanged') {
    if (written.coalescedCount !== 1) {
      throw new Error('durable remote snapshot commit was unexpectedly coalesced');
    }
    rememberRemoteCheckpoint(input.session, local, parseDurablePrimarySessionRecord(written.record).session);
    return written.kind === 'written'
      ? { kind: 'committed', record: written.record }
      : { kind: 'unchanged', record: written.record };
  }
  return written;
}

/** The canonical record no longer describes the Session this replica closed. */
class DurableBackgroundCloseNotApplicable extends Error {
  constructor(
    message: string,
    readonly shouldReleaseLease: boolean,
    readonly canonicalRevision: number | null,
  ) {
    super(message);
  }
}

export type DurableLarkBackgroundCloseResult =
  | { kind: 'committed'; record: DurableSessionRecord }
  | { kind: 'not_applicable'; reason: string }
  | Exclude<DurableSessionFacadeWriteResult, { kind: 'written' | 'unchanged' }>;

/**
 * Commit a close that happened without a lifecycle control (group idle,
 * message-listener completion, withdraw auto-close, etc.). Synchronizes the
 * canonical record through the Session lease so the next message in the topic
 * does not attempt to take over a runtime that has already closed.
 */
export async function commitDurableLarkBackgroundClose(input: {
  facade: DurableSessionFacade;
  session: Session;
  reason: string;
}): Promise<DurableLarkBackgroundCloseResult> {
  if (input.session.status !== 'closed') {
    return { kind: 'not_applicable', reason: 'local Session is not closed' };
  }
  const identity = primarySessionIdentity(input.session);
  const closedAt = input.session.closedAt ?? new Date().toISOString();
  const control: DurablePrimarySessionControl = {
    version: 1,
    type: 'botmux.lark.session-control-commit',
    operationId: boundedText(
      ['trusted-host.background-close', identity.larkAppId, input.session.sessionId, closedAt].join(':'),
      'durable background close operationId',
      1_024,
    ),
    larkAppId: identity.larkAppId,
    action: 'close',
    sessionId: input.session.sessionId,
    operatorOpenId: 'trusted-host',
    cardMessageId: 'none',
    source: 'trusted-host',
    result: {
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: 'close',
      sessionId: input.session.sessionId,
      status: 'closed',
      reason: boundedText(input.reason, 'durable background close reason', 256),
    },
  };
  const snapshot = cloneSession(input.session) as unknown as Session;
  let written: DurableSessionFacadeWriteResult;
  try {
    written = await input.facade.writeExactFromCurrent(identity.sessionKey, current => {
      if (!current) {
        throw new DurableBackgroundCloseNotApplicable('canonical Session is missing', true, null);
      }
      const parsed = parseDurablePrimarySessionRecord(current);
      if (parsed.session.sessionId !== input.session.sessionId) {
        throw new DurableBackgroundCloseNotApplicable('canonical Session was replaced', true, current.revision);
      }
      if (parsed.session.status !== 'active') {
        throw new DurableBackgroundCloseNotApplicable('canonical Session is already closed', true, current.revision);
      }
      const merged = preserveSessionCheckpoints(parsed.session, snapshot, input.session);
      if (merged.status !== 'closed') {
        throw new DurableBackgroundCloseNotApplicable(
          'canonical Session contract superseded background close',
          false,
          current.revision,
        );
      }
      const controls = [
        ...parsed.controls.filter(entry => entry.operationId !== control.operationId),
        control,
      ].slice(-DURABLE_PRIMARY_CONTROL_LIMIT);
      const next: DurablePrimarySessionProjection = {
        version: DURABLE_PRIMARY_SESSION_VERSION,
        type: 'botmux.session.primary',
        session: cloneSession(merged),
        admission: parsed.admission,
        admissions: parsed.admissions,
        control,
        controls,
      };
      return next as unknown as DurableJson;
    });
  } catch (error) {
    if (error instanceof DurableBackgroundCloseNotApplicable) {
      if (error.shouldReleaseLease) {
        await releaseObsoleteSessionLease(
          input.facade,
          identity.sessionKey,
          input.session.sessionId,
          error.canonicalRevision,
        );
      }
      return { kind: 'not_applicable', reason: error.message };
    }
    throw error;
  }
  if (written.kind === 'written' || written.kind === 'unchanged') {
    if (written.coalescedCount !== 1) {
      throw new Error('durable background close was unexpectedly coalesced');
    }
    await releaseObsoleteSessionLease(
      input.facade,
      identity.sessionKey,
      input.session.sessionId,
      written.record.revision,
    );
    return { kind: 'committed', record: written.record };
  }
  return written;
}

/**
 * Save pre-admission Session state under the existing active canonical identity.
 * This never admits the pending message or creates an input-acceptance receipt.
 * The caller may guard its Inbox claim/lifecycle again when the FIFO builder
 * actually runs and after the fenced write returns.
 */
export async function checkpointDurableLarkSession(input: {
  facade: DurableSessionFacade;
  message: DurableLarkMessageClaim;
  session: Session;
  assertCurrent?: () => void;
}): Promise<DurableLarkSessionCheckpointResult> {
  input.assertCurrent?.();
  const ownerCandidates = providerOwnerCandidates(input.session, input.message.messageId);
  const initialCommitTurnIds = new Set(
    (input.session.durablePrimaryInputCommits ?? []).map(proof => proof.turnId),
  );
  const sessionValue = cloneSession(input.session);
  const nextSession = sessionValue as unknown as Session;
  const messageAppId = boundedText(input.message.larkAppId, 'durable checkpoint larkAppId', 256);
  const identity = primarySessionIdentity(nextSession, messageAppId);
  if (identity.larkAppId !== input.message.larkAppId) {
    throw new Error('durable checkpoint Session does not belong to the inbox application');
  }
  if (nextSession.status !== 'active') {
    throw new Error('durable pre-admission checkpoint requires an active Session');
  }
  const written = await input.facade.writeExactFromCurrent(identity.sessionKey, current => {
    input.assertCurrent?.();
    if (!current) throw new Error('durable checkpoint canonical Session is missing');
    const parsed = parseDurablePrimarySessionRecord(current);
    if (current.sessionKey !== identity.sessionKey
        || parsed.session.sessionId !== nextSession.sessionId
        || parsed.session.larkAppId !== identity.larkAppId
        || parsed.session.status !== 'active') {
      throw new Error('durable checkpoint canonical Session changed before write');
    }
    input.assertCurrent?.();
    // Preserve the exact admission/control envelope, including legacy optional
    // fields. Only this frozen Session snapshot belongs to the checkpoint.
    const value = mergeEffortTaskConfirmations(parsed.session, nextSession);
    const saved = preserveSessionCheckpoints(parsed.session, value, input.session, ownerCandidates);
    return { ...object(current.value)!, session: cloneSession(saved) } as DurableJson;
  });
  input.assertCurrent?.();
  if (written.kind !== 'written' && written.kind !== 'unchanged') return written;
  if (written.coalescedCount !== 1) {
    throw new Error('durable pre-admission checkpoint was unexpectedly coalesced');
  }
  const persisted = parseDurablePrimarySessionRecord(written.record).session;
  synchronizeMergedEffortState(input.session, persisted, initialCommitTurnIds);
  rememberRemoteCheckpoint(input.session, nextSession, persisted);
  return { kind: 'checkpointed', lease: written.lease, record: written.record };
}

/**
 * Persist one exact canonical Session snapshot and mint the only committed
 * result accepted by the primary inbox consumer.
 */
export async function admitDurableLarkSession(input: {
  facade: DurableSessionFacade;
  message: DurableLarkMessageClaim;
  session: Session;
  /** Scheduled/output paths may replace a foreign closed row only with exact
   * predecessor proof; revalidated inside this final fenced CAS builder. */
  requireProvenSuccessor?: boolean;
}): Promise<DurableLarkSessionAdmissionResult> {
  const ownerCandidates = providerOwnerCandidates(input.session, input.message.messageId);
  const initialCommitTurnIds = new Set(
    (input.session.durablePrimaryInputCommits ?? []).map(proof => proof.turnId),
  );
  const confirmation = input.session.codexEffortTaskConfirmations?.find(item => item.messageId === input.message.messageId);
  const snapshot = confirmation ? { ...input.session, codexEffortTaskConfirmations:
    input.session.codexEffortTaskConfirmations!.map(item => item === confirmation ? { ...item, terminal: 'admitted' as const } : item) } : input.session;
  const projection = durablePrimarySessionProjection(snapshot, input.message);
  const next = projection.value as unknown as DurablePrimarySessionProjection;
  const written = await input.facade.writeExactFromCurrent(
    projection.sessionKey,
    current => {
      if (input.requireProvenSuccessor && current) {
        const currentSession = parseDurablePrimarySessionRecord(current).session;
        if (currentSession.sessionId !== snapshot.sessionId
            && successorPrimarySessionValue(current, snapshot) === undefined) {
          throw new Error('durable output cannot replace a foreign Session without exact predecessor proof');
        }
      }
      return mergePrimaryProjection(current, next, ownerCandidates, input.session);
    },
  );
  if (written.kind !== 'written' && written.kind !== 'unchanged') return written;
  if (written.coalescedCount !== 1) {
    throw new Error('durable primary admission was unexpectedly coalesced');
  }
  if (confirmation) confirmation.terminal = 'admitted';
  const persisted = parseDurablePrimarySessionRecord(written.record).session;
  synchronizeMergedEffortState(input.session, persisted, initialCommitTurnIds);
  rememberRemoteCheckpoint(input.session, next.session as unknown as Session, persisted);
  return {
    kind: 'committed',
    receipt: durableLarkAdmissionReceipt({
      message: input.message,
      lease: written.lease,
      record: written.record,
    }),
    lease: written.lease,
    record: written.record,
  };
}

/**
 * Acquire the canonical Session lease without changing its logical snapshot.
 *
 * Active-session materialization is a local side effect, so a replacement
 * replica must cross the distributed fencing boundary first.  The exact
 * same-value write deliberately advances the canonical revision: it proves
 * that the caller acquired the current owner epoch and prevents an expired
 * owner from presenting an old revision as fresh authority.
 */
export async function claimDurableLarkActiveSession(input: {
  facade: DurableSessionFacade;
  sessionKey: string;
  expectedSessionId: string;
  expectedLarkAppId: string;
}): Promise<DurableLarkActiveSessionClaimResult> {
  const expectedSessionKey = boundedText(
    input.sessionKey,
    'durable active takeover sessionKey',
    1_024,
  );
  if (expectedSessionKey !== input.sessionKey) {
    throw new Error('durable active takeover sessionKey must not contain leading or trailing whitespace');
  }
  const expectedSessionId = boundedText(
    input.expectedSessionId,
    'durable active takeover sessionId',
    256,
  );
  const expectedLarkAppId = boundedText(
    input.expectedLarkAppId,
    'durable active takeover larkAppId',
    256,
  );
  const written = await input.facade.writeExactFromCurrent(expectedSessionKey, current => {
    if (!current) throw new Error('durable active takeover canonical Session is missing');
    if (current.sessionKey !== expectedSessionKey) {
      throw new Error('durable active takeover canonical Session key mismatch');
    }
    const parsed = parseDurablePrimarySessionRecord(current);
    if (parsed.session.sessionId !== expectedSessionId
        || parsed.session.larkAppId !== expectedLarkAppId
        || parsed.session.status !== 'active') {
      throw new Error('durable active takeover canonical Session changed before claim');
    }
    return current.value;
  });
  if (written.kind !== 'written' && written.kind !== 'unchanged') return written;
  if (written.coalescedCount !== 1) {
    throw new Error('durable active takeover claim was unexpectedly coalesced');
  }
  if (written.record.sessionKey !== expectedSessionKey) {
    throw new Error('durable active takeover claim returned a mismatched Session key');
  }
  const claimed = parseDurablePrimarySessionRecord(written.record).session;
  if (claimed.sessionId !== expectedSessionId
      || claimed.larkAppId !== expectedLarkAppId
      || claimed.status !== 'active') {
    throw new Error('durable active takeover claim returned a mismatched Session');
  }
  rememberRemoteCheckpoint(claimed, claimed);
  return {
    kind: 'claimed',
    session: claimed,
    lease: written.lease,
    record: written.record,
  };
}
