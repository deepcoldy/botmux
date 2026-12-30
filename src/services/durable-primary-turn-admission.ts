import type { Session } from '../types.js';
import type { DaemonSession } from '../core/types.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';

export type DurablePrimaryExistingTurnDisposition = 'committed' | 'retry' | 'ready';

// Usage and TODO reports have no timestamp or per-turn sequence. A full
// Session can replace them only against a value this live replica observed.
// Keep that evidence off the wire: a replayed JSON snapshot is not a writer.
const remoteFields = ['remoteRunnerUsage', 'openTodos', 'activeTurnOwners', 'lastFailedTurn'] as const;
type RemoteField = typeof remoteFields[number];
type RemoteCheckpoint = Partial<Record<RemoteField, string[]>>;
type RemoteFailure = NonNullable<Session['lastFailedTurn']>;
type RemoteIdentitySource = Partial<Pick<Session, 'larkAppId' | 'sessionId' | 'remoteBackendState'>>;
type RemoteFailureClearSession = RemoteIdentitySource & Pick<Session, 'lastFailedTurn'>;
const remoteCheckpoints = new WeakMap<Session, RemoteCheckpoint>();

function remoteIdentity(session: RemoteIdentitySource) {
  const state = session.remoteBackendState;
  return [session.larkAppId ?? null, session.sessionId ?? null, state?.provider ?? null,
    state?.generation ?? null, state?.remoteSessionId ?? null] as const;
}

function remoteValue(session: Session, field: RemoteField): string {
  return canonicalJson([...remoteIdentity(session), session[field] ?? null]);
}

function sameRemoteFailure(a: RemoteFailure, b: RemoteFailure): boolean {
  return a.turnId === b.turnId && a.failedAt === b.failedAt;
}

// A first false -> true recovery upgrade is new worker evidence; re-marking the
// identical failure after its accepted clear is a replay. Keep a bounded,
// lineage-scoped tombstone because the persisted record alone cannot distinguish
// those transitions. Like the checkpoints, this proof is live-object local.
const RECOVERED_FAILURE_CLEAR_LIMIT = 64;
const recoveredFailureClears = new WeakMap<object, Set<string>>();

function recoveredFailureClearKey(session: RemoteIdentitySource, failure: RemoteFailure): string {
  return canonicalJson([...remoteIdentity(session), failure.turnId, failure.failedAt]);
}

function addRecoveredFailureClear(live: object, scope: RemoteIdentitySource, failure: RemoteFailure): void {
  const clears = recoveredFailureClears.get(live) ?? new Set<string>();
  const key = recoveredFailureClearKey(scope, failure);
  clears.delete(key);
  clears.add(key);
  if (clears.size > RECOVERED_FAILURE_CLEAR_LIMIT) {
    const oldest = clears.values().next().value;
    if (oldest) clears.delete(oldest);
  }
  recoveredFailureClears.set(live, clears);
}

/** Capture the clear at the live terminal boundary too. A marker can be set and
 * cleared before its first canonical write, which no store-side diff can see. */
export function noteRecoveredRemoteTurnClear(session: RemoteFailureClearSession): void {
  const failure = session.lastFailedTurn;
  if (failure?.recoveredRemoteTurn) addRecoveredFailureClear(session, session, failure);
}

function rememberRecoveredFailureClear(live: Session, beforeWrite: Session, saved: Session): void {
  const before = beforeWrite.lastFailedTurn;
  if (!before?.recoveredRemoteTurn) return;
  const after = saved.lastFailedTurn;
  if (after && sameRemoteFailure(before, after) && after.recoveredRemoteTurn) return;
  addRecoveredFailureClear(live, beforeWrite, before);
}

export function isClearedRecoveredFailureReplay(
  live: Session, current: Session, incoming: RemoteFailure,
): boolean {
  return incoming.recoveredRemoteTurn === true
    && (recoveredFailureClears.get(live)?.has(recoveredFailureClearKey(current, incoming)) ?? false);
}

/** Keep only the submitted fields the merge accepted. While a write has
 * no receipt the store may contain either the original or proposed value.
 * Neither grants authority until it matches the next fenced read. */
export function rememberRemoteCheckpoint(
  live: Session, submitted: Session, saved = submitted, beforeWrite?: Session,
): void {
  if (!submitted.remoteBackendState || !saved.remoteBackendState) return;
  const known = remoteCheckpoints.get(live);
  const checkpoint: RemoteCheckpoint = {};
  for (const field of remoteFields) {
    const options: string[] = [];
    const previous = beforeWrite && remoteValue(beforeWrite, field);
    if (previous && known?.[field]?.includes(previous)) options.push(previous);
    const value = remoteValue(submitted, field);
    if (!options.includes(value) && (submitted === saved || value === remoteValue(saved, field))) options.push(value);
    if (options.length) checkpoint[field] = options;
  }
  if (beforeWrite) rememberRecoveredFailureClear(live, beforeWrite, saved);
  remoteCheckpoints.set(live, checkpoint);
}

/** Read in the exact-write lane, after earlier checkpoints on this same live Session. */
export function matchesRemoteCheckpoint(live: Session, current: Session, field: RemoteField): boolean {
  return remoteCheckpoints.get(live)?.[field]?.includes(remoteValue(current, field)) ?? false;
}

// Observations must not add fields to ordinary routing/Session serialization.
const durableAdmissionReceipts = new WeakMap<object, number>();
export function recordDurableAdmissionReceipt(context: object, receivedAtMs: number): void {
  if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs < 0) throw new Error('invalid_durable_receipt_time');
  if (!durableAdmissionReceipts.has(context)) durableAdmissionReceipts.set(context, receivedAtMs);
}
export function durableAdmissionReceivedAt(context: object): number | undefined {
  return durableAdmissionReceipts.get(context);
}

/** Passive backlog admission never grants worker admission. A known held input
 * stays held after the switch is disabled; an existing worker commit is not a
 * new request. Returning undefined preserves the ordinary first-await boundary. */
export function tryDurableTakeover(
  state: { enabled: boolean; known: boolean; committed: boolean },
  repeatReceipt: () => Promise<void>,
  admit: () => Promise<void>,
): Promise<void> | undefined {
  if (state.known) return repeatReceipt();
  if (!state.enabled || state.committed) return undefined;
  return admit();
}

const REMOTE_ACTIVE_TURN_OWNER_LIMIT = 16;
// Do not persist provenance. Only the live provider callback may vouch for
// a sibling input when another message freezes the full Session first. The
// Session target survives session-store Object.assign round-trips; entry
// objects do not. Keep a bounded canonical fingerprint per observed turn so a
// cloned entry must still match the exact authority seen by this process.
const observedOwners = new WeakMap<Session, Map<string, string>>();

function observeRemoteActiveTurnOwner(
  session: Session,
  entry: NonNullable<Session['activeTurnOwners']>[number],
): void {
  const observed = observedOwners.get(session) ?? new Map<string, string>();
  observed.set(entry.turnId, canonicalJson(entry));
  const retained = new Set((session.activeTurnOwners ?? []).map(owner => owner.turnId));
  for (const turnId of observed.keys()) {
    if (!retained.has(turnId)) observed.delete(turnId);
  }
  observedOwners.set(session, observed);
}

/** Persist only host-authenticated authority for a provider-committed turn.
 * The recovered-turn gate additionally requires the exact current commit proof,
 * so this record alone never authorizes execution. */
export function rememberRemoteActiveTurnOwner(
  ds: DaemonSession,
  turnId: string,
  recordedAtMs: number = Date.now(),
): boolean {
  const active = ds.activeInteractiveTurn;
  if (!active || active.turnId !== turnId || active.caller.requestLarkAppId !== ds.larkAppId) return false;
  const entry = {
    turnId: active.turnId,
    caller: structuredClone(active.caller),
    ...(active.controller ? { controller: structuredClone(active.controller) } : {}),
    ...(active.userPrompt ? { userPrompt: active.userPrompt } : {}),
    recordedAtMs,
  };
  ds.session.activeTurnOwners = [
    ...(ds.session.activeTurnOwners ?? []).filter(owner => owner.turnId !== active.turnId),
    entry,
  ].slice(-REMOTE_ACTIVE_TURN_OWNER_LIMIT);
  observeRemoteActiveTurnOwner(ds.session, entry);
  return true;
}

/** Capture before JSON cloning strips the distinction between live owner
 * observations and unrelated history restored from a stale snapshot. */
export function providerOwnerCandidates(session: Session, messageId: string): ReadonlySet<string> {
  const ids = new Set([messageId]);
  const observed = observedOwners.get(session);
  for (const owner of session.activeTurnOwners ?? []) {
    if (observed?.get(owner.turnId) === canonicalJson(owner)) ids.add(owner.turnId);
  }
  return ids;
}

/** Add owners only alongside a new provider commit. Replaying a proof must
 * never restore a retired owner, even when the original writer retries. */
export function ownersWithNewProviderCommit(
  current: Session, next: Session, candidates?: ReadonlySet<string>,
): Session['activeTurnOwners'] {
  const saved = current.activeTurnOwners;
  if (!candidates || !current.larkAppId || !next.activeTurnOwners?.length) return saved;
  const merged = [...(saved ?? [])];
  for (const owner of next.activeTurnOwners) {
    const { turnId } = owner;
    if (!candidates.has(turnId) || merged.some(entry => entry.turnId === turnId)
      || current.durablePrimaryInputCommits?.some(proof => proof.turnId === turnId)
      || !next.durablePrimaryInputCommits?.some(proof => proof.turnId === turnId)
      || owner.caller?.requestLarkAppId !== current.larkAppId
      || (owner.controller && owner.controller.requestLarkAppId !== current.larkAppId)) continue;
    merged.push(owner);
  }
  return merged.length === (saved?.length ?? 0) ? saved : merged.slice(-REMOTE_ACTIVE_TURN_OWNER_LIMIT);
}

/** Restore authority only for the exact provider-owned turn being recovered.
 * A different in-memory owner is newer and must never be overwritten. */
export function restoreRemoteActiveTurnOwner(ds: DaemonSession, turnId: string): boolean {
  if (ds.activeInteractiveTurn) return ds.activeInteractiveTurn.turnId === turnId;
  const owner = ds.session.activeTurnOwners?.slice().reverse().find(entry => entry.turnId === turnId);
  if (!owner || owner.caller.requestLarkAppId !== ds.larkAppId
      || (owner.controller && owner.controller.requestLarkAppId !== ds.larkAppId)) return false;
  ds.activeInteractiveTurn = {
    turnId,
    caller: structuredClone(owner.caller),
    ...(owner.controller ? { controller: structuredClone(owner.controller) } : {}),
    ...(owner.userPrompt ? { userPrompt: owner.userPrompt } : {}),
  };
  return true;
}

/** Terminal evidence ends steer eligibility but leaves other bounded history. */
export function forgetRemoteActiveTurnOwner(ds: DaemonSession, turnId: string): boolean {
  const observed = observedOwners.get(ds.session);
  observed?.delete(turnId);
  if (observed?.size === 0) observedOwners.delete(ds.session);
  const previous = ds.session.activeTurnOwners;
  if (!previous?.some(owner => owner.turnId === turnId)) return false;
  const next = previous.filter(owner => owner.turnId !== turnId);
  // undefined means this owner never observed the ledger (for example after a
  // mixed-version takeover); [] is an authoritative all-terminal observation.
  ds.session.activeTurnOwners = next;
  return true;
}

/** An ambiguous recovered turn may still be provider-owned and reattachable;
 * retain its exact owner for that recovery. Definitive terminals retire it. */
export function settleRemoteActiveTurnOwner(
  ds: DaemonSession,
  terminal: { turnId: string; status: string },
): boolean {
  if (terminal.status === 'ambiguous') return false;
  return forgetRemoteActiveTurnOwner(ds, terminal.turnId);
}

export type DurablePrimaryRejectedLiveSendDisposition = 'retry' | 'ignored';
export type DurablePrimaryInputCommit = NonNullable<Session['durablePrimaryInputCommits']>[number];
export type DurablePrimaryWorkerStartBlocker = 'pending-repo' | 'in-flight-claim';

export interface DurablePrimaryTurnRuntimeState {
  session: Pick<Session, 'durablePrimaryInputCommits'>;
  worker?: { killed?: boolean } | null;
  cliReady?: boolean;
  activeInteractiveTurn?: unknown;
  /** This exact ingress was independently authorized as a subordinate steer of
   * the active turn. It may cross the busy gate and does not wait for
   * `cliReady`; it still requires a live worker, and the backend/provider
   * rejects a steer without an acknowledged active turn. */
  allowActiveTurnSteer?: boolean;
  /** A real worker-null start conflict, never a durable recovery journal. */
  workerStartBlocker?: DurablePrimaryWorkerStartBlocker;
}

/** Pure admission decision used before any daemon-side business-turn effect. */
export function durablePrimaryExistingTurnDisposition(
  state: DurablePrimaryTurnRuntimeState,
  turnId: string,
): DurablePrimaryExistingTurnDisposition {
  if (state.session.durablePrimaryInputCommits?.some(item => item.turnId === turnId)) {
    return 'committed';
  }
  return durablePrimarySessionAdmitsTurns(state) ? 'ready' : 'retry';
}

/** Whether the Session would admit a not-yet-committed turn right now. A
 * turn retried because this was false becomes deliverable once it is true. */
export function durablePrimarySessionAdmitsTurns(state: DurablePrimaryTurnRuntimeState): boolean {
  if (!state.worker || state.worker.killed) {
    // A dead/missing worker is recoverable through the existing cold-refork
    // path. Treating it as merely busy would leave the durable Inbox row in an
    // unbounded retry loop while this replica keeps renewing the Session lease.
    // Only an already-owned start boundary must remain retry-only.
    return !state.workerStartBlocker;
  }
  if (state.allowActiveTurnSteer) return true;
  return !!state.cliReady && !state.activeInteractiveTurn;
}

/** A primary Inbox claim cannot settle until the worker proves input acceptance. */
export function durablePrimaryRejectedLiveSendDisposition(
  durablePrimaryDispatch: boolean,
): DurablePrimaryRejectedLiveSendDisposition {
  return durablePrimaryDispatch ? 'retry' : 'ignored';
}

/** Progress identity for a live-worker refusal: the worker generation plus
 * process id. Unchanged across retries ⇒ the refusal cannot heal by itself. */
export function durablePrimaryLiveWorkerProgressToken(ds: {
  workerGeneration?: number;
  worker?: { pid?: number } | null;
}): string {
  return `live-worker:${ds.workerGeneration ?? 0}:${ds.worker?.pid ?? 0}`;
}

/** Primary retries remain replayable until canonical admission is committed.
 * An admitted attempt that still asked the Inbox to retry (its provider
 * receipt wait expired) must stay replayable too: only the redelivery can see
 * the late receipt and commit the canonical admission. */
export function shouldPersistTriggeredMessage(input: {
  durablePrimaryDispatch: boolean;
  handlerCompleted: boolean;
  admitted: boolean;
  retryPending?: boolean;
}): boolean {
  return input.durablePrimaryDispatch
    ? input.admitted && !input.retryPending
    : input.handlerCompleted || input.admitted;
}

export function appendDurablePrimaryInputCommit(
  previous: readonly DurablePrimaryInputCommit[],
  input: Omit<DurablePrimaryInputCommit, 'version'>,
  limit: number,
): { history: DurablePrimaryInputCommit[]; added: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('durable primary input commit limit must be positive');
  }
  if (previous.some(item => item.turnId === input.turnId)) {
    return { history: [...previous], added: false };
  }
  return {
    history: [...previous, { version: 1 as const, ...input }].slice(-limit),
    added: true,
  };
}
