import type { DaemonToWorker, WorkerToDaemon } from '../types.js';
import { isCodexAppCliId } from '../adapters/cli/types.js';
import type { DaemonSession } from './types.js';
import { cliWaitDeliveryKind } from './wait-dispatch.js';

export type DeliveryState = 'pending' | 'written' | 'queued' | 'steering' | 'acceptedInTurn'
  | 'fallback' | 'startedSeparately' | 'failed' | 'cancelled' | 'unknown';

export interface DeliveryCardRow {
  ordinal: number;
  receivedAtMs: number;
  state: DeliveryState;
  preview?: string;
}

interface DeliveryRow extends DeliveryCardRow {
  target: string;
  turnId: string;
  dispatchAttempt?: number;
  dispatchId?: string;
  /** Daemon-local admission sequence of the physical send whose token currently
   *  owns this projection row. Lets rollback remove only the rejected send's row
   *  and preserve a same-attempt retransmission row. */
  admissionSeq?: number;
  serial: boolean;
  writeId?: string;
  appTurnId?: string;
}

interface DeliveryLane {
  parent?: string;
  nextOrdinal: number;
  rows: DeliveryRow[];
}

interface DeliveryView {
  generation: number;
  sessionId: string;
  chatId: string;
  lanes: Map<string, DeliveryLane>;
  /** Turn → owning target, retained past row aging so a late promote for an
   *  aged-out turn only touches its own lane, never the currently viewed one. */
  turnTargets: Map<string, string>;
  /** Per-turn ordered, bounded history of physical admissions, kept independently
   *  of the five-row display window so a rejected newest admission can roll back
   *  to the immediately preceding valid identity instead of falling into a
   *  permissive void. Each genuine send gets its own daemon-local sequence token:
   *  a same-attempt retransmission is a distinct token, so rejecting one send does
   *  not invalidate a still-valid sibling. The last token's identity is the
   *  current high-water. A numeric identity is a durable attempt; the
   *  `'attemptless'` marker records an attemptless redelivery (PrincipalLane /
   *  XPI shared-CWD). Generation scoped and LRU-bounded. */
  turnAttempts: Map<string, AttemptAdmission[]>;
}

/** One physical admission (a real worker send) for a turn. `seq` is a
 *  daemon-local monotonic token that distinguishes retransmissions sharing the
 *  same {@link AttemptHighWater} identity. */
interface AttemptAdmission {
  seq: number;
  identity: AttemptHighWater;
}

type Message = Extract<DaemonToWorker, { type: 'message' }>;
type Evidence = Extract<WorkerToDaemon, { type: 'type_ahead_queued' | 'type_ahead_delivered' |
  'type_ahead_turn_dropped' | 'type_ahead_queue_snapshot' | 'native_input_consumed' | 'turn_progress' |
  'steer_progress' | 'steer_accepted' }>
  | { type: 'promoted' | 'failed' | 'cancelled' | 'unknown'; turnId: string; dispatchAttempt?: number };

// A display cache only. Never use this bounded history to schedule, count or replay input.
const recent = new WeakMap<DaemonSession, DeliveryView>();
const DELIVERY_TARGET_LIMIT = 16;
// Turn→target bindings outlive the five-row window, but stay bounded for long sessions.
const DELIVERY_TURN_TARGET_LIMIT = 256;
// Attempt high-water bindings are tiny per turn and also bounded.
const DELIVERY_TURN_ATTEMPT_LIMIT = 512;
// Per-turn identity stack only needs to roll back a short chain of recent
// rejections; older identities are already fenced by the retained top.
const DELIVERY_TURN_ATTEMPT_HISTORY_LIMIT = 16;
/** Sentinel for a latest attemptless admission (dispatchAttempt undefined). */
const ATTEMPTLESS_HIGH_WATER = 'attemptless' as const;
type AttemptHighWater = number | typeof ATTEMPTLESS_HIGH_WATER;
// Daemon-local monotonic admission sequence. In-memory only: it distinguishes
// same-attempt retransmissions within a generation view and never needs
// persistence (the fence is a display-side, generation-scoped projection).
let deliveryAdmissionSeq = 0;

export function messageDeliveryCliSupported(cli: string | undefined): boolean {
  return isCodexAppCliId(cli) || cli === 'codex' || cli === 'traex';
}

function current(ds: DaemonSession): DeliveryView | undefined {
  const view = recent.get(ds);
  if (view && view.sessionId === ds.session.sessionId && view.chatId === ds.chatId
    && view.generation === ds.workerGeneration && view.generation === ds.session.workerGeneration) return view;
}

function currentLane(ds: DaemonSession, target = ds.streamCardReplyTargetKey): DeliveryLane | undefined {
  return target ? current(ds)?.lanes.get(target) : undefined;
}

function locate(view: DeliveryView, turnId: string): { lane: DeliveryLane; row: DeliveryRow } | undefined {
  for (const lane of view.lanes.values()) {
    const row = lane.rows.find(item => item.turnId === turnId);
    if (row) return { lane, row };
  }
}

function trimTargets(view: DeliveryView): void {
  while (view.lanes.size > DELIVERY_TARGET_LIMIT) {
    // Prefer collecting a settled target. If every target is live, bound memory
    // by the least-recently-used target rather than letting one chat grow forever.
    const inactive = [...view.lanes].find(([, lane]) => lane.rows.every(row =>
      row.state === 'acceptedInTurn' || row.state === 'startedSeparately'
      || row.state === 'failed' || row.state === 'cancelled'));
    const oldest = inactive?.[0] ?? view.lanes.keys().next().value;
    if (typeof oldest !== 'string') return;
    view.lanes.delete(oldest);
    for (const [turnId, target] of view.turnTargets) {
      if (target === oldest) view.turnTargets.delete(turnId);
    }
  }
}

function rememberTurnTarget(view: DeliveryView, turnId: string, target: string): void {
  // Refresh LRU position without changing the binding.
  view.turnTargets.delete(turnId);
  view.turnTargets.set(turnId, target);
  while (view.turnTargets.size > DELIVERY_TURN_TARGET_LIMIT) {
    const oldestTurn = view.turnTargets.keys().next().value;
    if (typeof oldestTurn !== 'string') return;
    view.turnTargets.delete(oldestTurn);
  }
}

function rememberTurnAttempt(view: DeliveryView, turnId: string, attempt: number | undefined): number | undefined {
  const identity: AttemptHighWater = attempt === undefined ? ATTEMPTLESS_HIGH_WATER : attempt;
  let history = view.turnAttempts.get(turnId);
  if (!history) {
    history = [];
    view.turnAttempts.set(turnId, history);
  }
  // Reject a stale numeric re-entry against the HIGHEST numeric identity still
  // retained for the turn, not just the stack top: an attemptless redelivery may
  // sit on top of a newer numeric, and an old numeric note must not downgrade
  // the fence past that attemptless identity. Strict "<" keeps a same-attempt
  // retransmission (equal) as a distinct token below.
  let maxNumeric = Number.NEGATIVE_INFINITY;
  for (const token of history) {
    if (typeof token.identity === 'number' && token.identity > maxNumeric) maxNumeric = token.identity;
  }
  if (attempt !== undefined && attempt < maxNumeric) return undefined;
  // Refresh LRU position (delete + re-set) and append a distinct sequence token
  // for this physical admission. Identical identities are intentionally not
  // collapsed: a retransmission is a separate send that one rejection must not
  // invalidate.
  view.turnAttempts.delete(turnId);
  const seq = ++deliveryAdmissionSeq;
  history.push({ seq, identity });
  while (history.length > DELIVERY_TURN_ATTEMPT_HISTORY_LIMIT) history.shift();
  view.turnAttempts.set(turnId, history);
  while (view.turnAttempts.size > DELIVERY_TURN_ATTEMPT_LIMIT) {
    const oldestTurn = view.turnAttempts.keys().next().value;
    if (typeof oldestTurn !== 'string') return seq;
    view.turnAttempts.delete(oldestTurn);
  }
  return seq;
}

export function beginDelivery(ds: DaemonSession, message: Message, target: string, displayText?: string): boolean {
  const { turnId, dispatchAttempt, codexAppDispatchId: dispatchId } = message;
  const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  const generation = ds.workerGeneration;
  if (!turnId?.startsWith('om_') || !messageDeliveryCliSupported(cli)
    || generation === undefined || generation !== ds.session.workerGeneration
    || ds.lastScreenStatus !== 'working' || ds.captureIdentity?.turnId === turnId
    || ds.adoptedFrom || ds.initConfig?.adoptMode || ds.session.backendType === 'remote-runner'
    || message.scheduledRun || message.vcMeetingImTurnOrigin || message.foreignBotInput
    || message.rerouteEnvelope || message.nativeQuestionAnswer) return false;
  let view = current(ds);
  if (!view) {
    view = { generation, chatId: ds.chatId, sessionId: ds.session.sessionId, lanes: new Map(), turnTargets: new Map(), turnAttempts: new Map() };
    recent.set(ds, view);
  }
  const previous = locate(view, turnId);
  if (previous && previous.row.dispatchAttempt === dispatchAttempt && previous.row.dispatchId === dispatchId) return false;
  if (previous) previous.lane.rows = previous.lane.rows.filter(row => row !== previous.row);
  const lane = view.lanes.get(target) ?? { parent: ds.captureIdentity?.turnId, nextOrdinal: 1, rows: [] };
  const serial = !!message.queueAfterActiveTurn || (isCodexAppCliId(cli) && !message.codexAppSteerable);
  const preview = ds.chatType === 'p2p' && displayText
    ? Array.from(displayText.replace(/\s+/gu, ' ').trim()).slice(0, 20).join('') : undefined;
  const row: DeliveryRow = {
    turnId, target, dispatchAttempt, dispatchId, serial, state: 'pending', preview,
    receivedAtMs: message.enqueuedAt ?? Date.now(), ordinal: lane.nextOrdinal++,
  };
  lane.rows = [...lane.rows.slice(-4), row];
  // Refresh the target's LRU position without replacing unrelated target lanes.
  view.lanes.delete(target);
  view.lanes.set(target, lane);
  rememberTurnTarget(view, turnId, target);
  // Note: the attempt high-water is intentionally NOT recorded here. beginDelivery
  // is a display projection and also runs on pending-dedup calls that perform no
  // new IPC; recording it would let a dedup re-admission downgrade the fence.
  // The high-water is recorded only at genuine admission/send boundaries.
  trimTargets(view);
  return true;
}

/** A delayed cancellation ACK must never retire a later admission of the same turn. */
export function pendingCancellation(ds: DaemonSession, turnId: string): (() => boolean) | undefined {
  const view = current(ds);
  const item = view && locate(view, turnId)?.row;
  if (!item || item.state !== 'pending' || item.writeId || item.dispatchAttempt !== undefined) return;
  return () => {
    const live = current(ds);
    return !!live && locate(live, turnId)?.row === item && !item.writeId
      && observeDelivery(ds, { type: 'cancelled', turnId });
  };
}

export function observeDelivery(ds: DaemonSession, event: Evidence): boolean {
  const view = current(ds);
  if (!view) return false;
  if (event.type === 'type_ahead_turn_dropped' || event.type === 'type_ahead_queue_snapshot') {
    let changed = false;
    for (const lane of view.lanes.values()) {
      for (const item of lane.rows) {
        if (!item.writeId) continue;
        if (event.type === 'type_ahead_turn_dropped') {
          if (item.turnId !== event.turnId || item.dispatchAttempt !== event.dispatchAttempt) continue;
        } else {
          if (event.turnIds.includes(item.turnId)) continue;
          // A legacy snapshot cannot adjudicate an attempted row. With attempt
          // metadata, only the matching attempt may mark that row unknown.
          if (item.dispatchAttempt !== undefined && !event.dispatchAttempts) continue;
          if (item.dispatchAttempt !== (event.dispatchAttempts?.[item.turnId] ?? undefined)) continue;
        }
        if (item.state === 'queued' || item.state === 'written' || item.state === 'pending' || item.state === 'fallback') {
          item.state = 'unknown';
          changed = true;
        }
      }
    }
    return changed;
  }
  const found = locate(view, event.turnId);
  const row = found?.row;
  // A row that aged out still belongs to the target it was admitted under.
  // Resolve that owner lane instead of falling back to the currently viewed
  // target, which a stale promote from another thread must never mutate.
  const ownerTarget = view.turnTargets.get(event.turnId);
  const ownerLane = ownerTarget ? view.lanes.get(ownerTarget) : undefined;
  const lane = found?.lane ?? ownerLane ?? (event.type === 'promoted' ? undefined : currentLane(ds));
  if (event.type === 'promoted' && lane && lane.parent !== event.turnId) {
    if (row && (row.dispatchAttempt !== event.dispatchAttempt || row.state === 'acceptedInTurn')) return false;
    // The promoted head can already have aged out of this target's small view.
    lane.rows = row ? lane.rows.slice(lane.rows.indexOf(row)) : lane.rows.filter(item =>
      item.state === 'pending' || item.state === 'written' || item.state === 'queued' || item.state === 'fallback');
    lane.parent = event.turnId;
    // Capture can move before Enter is sent. Only promote a confirmed serial write.
    if (row && (row.state === 'queued' || row.state === 'fallback')) row.state = 'startedSeparately';
    else if (row?.state === 'steering') row.state = 'unknown';
    return true;
  }
  if (!lane || !row || row.state === 'cancelled' || row.state === 'failed' || row.state === 'acceptedInTurn'
    || row.state === 'startedSeparately') return false;
  const previous = row.state;
  switch (event.type) {
    case 'type_ahead_queued':
      // A physical write belongs to one exact attempt. A late queued observation
      // from a retired attempt must not adopt its writeId onto the newer row.
      if (event.dispatchAttempt !== row.dispatchAttempt) return false;
      if (event.writeId && row.writeId === event.writeId) return false;
      row.writeId = event.writeId;
      row.appTurnId = undefined;
      row.state = 'pending';
      break;
    case 'type_ahead_delivered': {
      // Consume only the receipt the existing queue validator accepted for this write.
      const receipt = ds.typeAheadDeliveryByTurnId?.get(row.turnId);
      if (event.dispatchAttempt !== row.dispatchAttempt
        || previous !== 'pending' || !receipt || !event.writeId || event.writeId !== row.writeId
        || event.writeId !== ds.typeAheadWriteIdByTurnId?.get(row.turnId)) return false;
      const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
      row.state = row.serial || cliWaitDeliveryKind(cli, receipt) === 'queued' ? 'queued' : 'written';
      break;
    }
    case 'steer_progress':
    case 'steer_accepted':
      if (row.serial || !event.dispatchId || event.dispatchId !== row.dispatchId
        || event.dispatchAttempt !== row.dispatchAttempt) return false;
      if (event.type === 'steer_progress' && event.phase === 'attempt') {
        if (previous !== 'pending' && previous !== 'written') return false;
        row.appTurnId = event.appTurnId;
        row.state = 'steering';
      } else {
        if ((previous !== 'steering' && previous !== 'unknown') || event.appTurnId !== row.appTurnId) return false;
        row.state = event.type === 'steer_accepted' || (event.type === 'steer_progress' && event.phase === 'accepted')
          ? 'acceptedInTurn' : event.type === 'steer_progress' && event.phase === 'fallback' ? 'fallback' : 'unknown';
      }
      break;
    case 'native_input_consumed':
      if (event.dispatchAttempt !== row.dispatchAttempt) return false;
      if (event.proofKind === 'codex_rpc_turn_steer') row.state = 'acceptedInTurn';
      else if (event.proofKind === 'codex_rpc_turn_start') row.state = 'startedSeparately';
      break;
    case 'turn_progress':
      if (event.dispatchAttempt !== row.dispatchAttempt || lane.parent !== row.turnId) return false;
      row.state = 'startedSeparately';
      break;
    default:
      if (event.type === 'promoted' || event.dispatchAttempt !== row.dispatchAttempt) return false;
      // Queue cancellation is only valid for the exact still-pending write. A
      // terminal failure/unknown outcome may correct every nonterminal phase,
      // including an already completed physical write or an in-flight steer.
      if (event.type === 'cancelled' && previous !== 'pending') return false;
      row.state = event.type;
  }
  return row.state !== previous;
}

export function latestDeliveryMatches(ds: DaemonSession, turnId: string): boolean {
  return currentLane(ds)?.rows.at(-1)?.turnId === turnId;
}

/** Record the admitted dispatch attempt at the authoritative admission path,
 *  independent of card-display eligibility. The sidecar attempt fence runs even
 *  when beginDelivery is skipped (card disabled / silent / etc.), so the
 *  high-water must not be fed only by the display projection. Creates the
 *  generation-scoped metadata view when no display row exists yet. */
export function noteDeliveryAdmissionAttempt(
  ds: DaemonSession,
  turnId: string | undefined,
  attempt: number | undefined,
): void {
  if (!turnId?.startsWith('om_')) return;
  const generation = ds.workerGeneration;
  if (generation === undefined || generation !== ds.session.workerGeneration) return;
  let view = current(ds);
  if (!view) {
    view = {
      generation, chatId: ds.chatId, sessionId: ds.session.sessionId,
      lanes: new Map(), turnTargets: new Map(), turnAttempts: new Map(),
    };
    recent.set(ds, view);
  }
  const seq = rememberTurnAttempt(view, turnId, attempt);
  // Pair the new admission token with the current projection row for this same
  // identity so rollback can target the exact physical send's row. The newest
  // send owns the surviving row (a retransmission replaces/reuses the turn's
  // single row), so overwrite any prior seq on it.
  if (seq !== undefined) {
    const located = locate(view, turnId);
    if (located && located.row.dispatchAttempt === attempt) located.row.admissionSeq = seq;
  }
}

/** Roll back optimistic admission state when the worker definitively rejects an
 *  attempt BEFORE admission (`turn_input_rejected { rejectedBeforeAdmission }`).
 *  The watermark was advanced at physical send, but the worker never admitted the
 *  attempt, so leaving it would fence the prior admitted attempt's valid events.
 *  The rejection names only the attempt identity (not the per-send sequence), so
 *  exactly ONE oldest matching admission token is invalidated (FIFO): a same
 *  attempt retransmission is a distinct token and survives a single rejection,
 *  while repeated rejections walk the chain back. Removing the top restores the
 *  immediately preceding valid identity; removing a deeper token never touches the
 *  newer current identity. Optimistic display rows for the rejected identity are
 *  dropped so the row fence cannot keep blocking the prior attempt. */
export function rollbackDeliveryAdmissionAttempt(
  ds: DaemonSession,
  turnId: string,
  attempt: number | undefined,
): void {
  if (!turnId?.startsWith('om_')) return;
  const view = current(ds);
  if (!view) return;
  const identity: AttemptHighWater = attempt === undefined ? ATTEMPTLESS_HIGH_WATER : attempt;
  const history = view.turnAttempts.get(turnId);
  let removedSeq: number | undefined;
  if (history && history.length > 0) {
    // FIFO by daemon-local admission sequence: invalidate the oldest still-recorded
    // admission of this identity (the first physical send's rejection before its
    // retransmission). Same-attempt tokens carry distinct seq values.
    let idx = -1;
    let oldestSeq = Number.POSITIVE_INFINITY;
    history.forEach((token, i) => {
      if (token.identity === identity && token.seq < oldestSeq) {
        oldestSeq = token.seq;
        idx = i;
      }
    });
    if (idx >= 0) {
      removedSeq = history[idx]!.seq;
      history.splice(idx, 1);
    }
    if (history.length === 0) view.turnAttempts.delete(turnId);
  }
  // A same-identity retransmission token may still be live after this rejection.
  const sameIdentitySurvives = !!history?.some(token => token.identity === identity);
  for (const lane of view.lanes.values()) {
    const kept = lane.rows.filter(row => {
      if (row.turnId !== turnId || row.dispatchAttempt !== attempt) return true;
      // Seq-tagged row: drop only the row owned by the exact rejected send. A
      // surviving same-attempt retransmission row carries a newer seq and stays.
      if (removedSeq !== undefined && row.admissionSeq !== undefined) {
        return row.admissionSeq !== removedSeq;
      }
      // Untagged row / no token correlation: preserve it while a sibling token of
      // the same identity survives (retransmission); only remove when the identity
      // is fully rolled back, matching the legacy identity-based cleanup.
      return sameIdentitySurvives;
    });
    if (kept.length !== lane.rows.length) lane.rows = kept;
  }
}

/** Whether a physical-write observation belongs to the attempt currently tracked
 *  for this turn.
 *
 *  The fence rejects only events older than the newest admitted identity:
 *  - a numeric event strictly older than the numeric high-water (or display row);
 *  - any numeric event after an explicit attemptless admission, which is the
 *    newest identity (numeric → attemptless redelivery).
 *  Equality is the same/current attempt (duplicates handled by writeId
 *  idempotency), and a newer numeric event is accepted.
 *
 *  Attemptless events are allowed through: a numeric → attemptless redelivery
 *  (PrincipalLane / XPI shared-CWD) is a legitimate new admission, and its
 *  per-write writeId token invalidates stale receipts in the sidecar. The
 *  display cache missing entirely keeps the legacy permissive behavior. */
export function deliveryAttemptCurrent(ds: DaemonSession, turnId: string, dispatchAttempt: number | undefined): boolean {
  const view = current(ds);
  if (!view) return true;
  const history = view.turnAttempts.get(turnId);
  const highWater: AttemptHighWater | undefined = history && history.length > 0
    ? history[history.length - 1]!.identity
    : undefined;
  const row = locate(view, turnId)?.row;

  if (highWater === ATTEMPTLESS_HIGH_WATER) {
    return dispatchAttempt === undefined;
  }
  if (dispatchAttempt === undefined) {
    // A numeric high-water/row is the newer identity after an earlier
    // attemptless redelivery; a late undefined event is stale.
    if (typeof highWater === 'number') return false;
    if (row && row.dispatchAttempt !== undefined) return false;
    return true;
  }
  if (typeof highWater === 'number' && dispatchAttempt < highWater) return false;
  if (row?.dispatchAttempt !== undefined && dispatchAttempt < row.dispatchAttempt) return false;
  return true;
}

export function deliveryRows(ds: DaemonSession): DeliveryCardRow[] | undefined {
  const lane = currentLane(ds);
  if (!lane || ds.lastScreenStatus !== 'working' || !lane.rows.length) return;
  return lane.rows.map(({ ordinal, receivedAtMs, state, preview }) => ({
    ordinal, receivedAtMs, state, ...(ds.chatType === 'p2p' && preview ? { preview } : {}),
  }));
}
