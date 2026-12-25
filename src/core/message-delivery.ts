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
  /** Per-turn stack of projection rows displaced by a newer send's row. When a
   *  newer admission is rejected before admission, its row is removed and the
   *  most recently displaced predecessor row is restored so receipts for the
   *  still-valid attempt have a row to update. Bounded and generation-scoped. */
  displacedRows: Map<string, DeliveryRow[]>;
  /** Synchronous correlation between the physical-send admission recorded at the
   *  send boundary and the display row beginDelivery creates immediately after
   *  (production order is performSend() then beginDelivery()). Maps turnId to
   *  the just-recorded admission: `seq` is the owner token, or `null` when the
   *  send was refused by the stale high-water guard (so its row is unowned/stale).
   *  Consumed when the row is created. */
  pendingRowOwner: Map<string, { attempt: number | undefined; seq: number | null }>;
}

/** One physical admission (a real worker send) for a turn. `seq` is a
 *  daemon-local monotonic token that distinguishes retransmissions sharing the
 *  same {@link AttemptHighWater} identity. `confirmed` is set once a queued /
 *  delivered receipt proves the worker admitted that send; a
 *  `rejectedBeforeAdmission` event can never invalidate a confirmed token. */
interface AttemptAdmission {
  seq: number;
  identity: AttemptHighWater;
  confirmed: boolean;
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
// rejections. This caps the number of ATTEMPTLESS tokens retained: an
// attemptless redelivery flood must never evict the sparse numeric high-water
// tokens, which are retained separately (and protected by the hard total cap).
const DELIVERY_TURN_ATTEMPTLESS_LIMIT = 16;
// Hard safety cap on total tokens for a pathological numeric-retry loop.
const DELIVERY_TURN_ATTEMPT_HARD_LIMIT = 128;
// Displaced predecessor rows retained per turn for rollback restoration.
const DELIVERY_TURN_DISPLACED_ROW_LIMIT = 8;
// Each display lane projects at most this many rows (matches beginDelivery's
// slice(-4) + append). Restored rows must honor the same bound.
const DELIVERY_LANE_ROW_LIMIT = 5;
/** Sentinel for a latest attemptless admission (dispatchAttempt undefined). */
const ATTEMPTLESS_HIGH_WATER = 'attemptless' as const;
type AttemptHighWater = number | typeof ATTEMPTLESS_HIGH_WATER;
// Daemon-local monotonic admission sequence. In-memory only: it distinguishes
// same-attempt retransmissions within a generation view and never needs
// persistence (the fence is a display-side, generation-scoped projection).
let deliveryAdmissionSeq = 0;

/** Claude Code family shares one adapter/transcript bridge (claudeDataDir), so
 *  its mid-turn absorption proof (`claude_transcript_user_record`) applies to
 *  every variant. */
const CLAUDE_FAMILY_CLI_IDS: ReadonlySet<string> = new Set(['claude-code', 'seed', 'relay', 'genius']);

export function messageDeliveryCliSupported(cli: string | undefined): boolean {
  return isCodexAppCliId(cli) || cli === 'codex' || cli === 'traex'
    || (cli !== undefined && CLAUDE_FAMILY_CLI_IDS.has(cli));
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
  history.push({ seq, identity, confirmed: false });
  // Bound attemptless redelivery history by evicting the OLDEST attemptless
  // tokens only. A flood of attemptless sends must never push the sparse numeric
  // high-water out of the window (the P2-2 hole), so numeric tokens survive.
  let attemptlessCount = 0;
  for (const token of history) if (token.identity === ATTEMPTLESS_HIGH_WATER) attemptlessCount += 1;
  while (attemptlessCount > DELIVERY_TURN_ATTEMPTLESS_LIMIT) {
    const idx = history.findIndex(token => token.identity === ATTEMPTLESS_HIGH_WATER);
    if (idx < 0) break;
    history.splice(idx, 1);
    attemptlessCount -= 1;
  }
  // Hard cap for a pathological numeric-retry loop: drop the oldest token.
  while (history.length > DELIVERY_TURN_ATTEMPT_HARD_LIMIT) history.shift();
  view.turnAttempts.set(turnId, history);
  while (view.turnAttempts.size > DELIVERY_TURN_ATTEMPT_LIMIT) {
    const oldestTurn = view.turnAttempts.keys().next().value;
    if (typeof oldestTurn !== 'string') return seq;
    view.turnAttempts.delete(oldestTurn);
    view.displacedRows.delete(oldestTurn);
    view.pendingRowOwner.delete(oldestTurn);
  }
  return seq;
}

/** Mark the oldest pending token of this identity as admitted by a queued /
 *  delivered receipt. A confirmed token is never removed by a later
 *  `rejectedBeforeAdmission` event: that rejection can only target a different,
 *  still-pending physical send sharing the attempt identity. */
export function confirmDeliveryAdmission(
  ds: DaemonSession,
  turnId: string | undefined,
  attempt: number | undefined,
): void {
  if (!turnId?.startsWith('om_')) return;
  const view = current(ds);
  if (!view) return;
  const identity: AttemptHighWater = attempt === undefined ? ATTEMPTLESS_HIGH_WATER : attempt;
  const history = view.turnAttempts.get(turnId);
  if (!history) return;
  // FIFO correspondence: the earliest pending token of this identity is the
  // send the worker just admitted. Already-confirmed tokens are left untouched.
  const token = history.find(item => item.identity === identity && !item.confirmed);
  if (token) token.confirmed = true;
}

/** Save a row displaced by a newer same-turn row so rollback can restore it. */
function rememberDisplacedRow(view: DeliveryView, turnId: string, row: DeliveryRow): void {
  let stack = view.displacedRows.get(turnId);
  if (!stack) {
    stack = [];
    view.displacedRows.set(turnId, stack);
  }
  stack.push(row);
  while (stack.length > DELIVERY_TURN_DISPLACED_ROW_LIMIT) stack.shift();
  view.displacedRows.delete(turnId);
  view.displacedRows.set(turnId, stack);
}

/** Insert a row in ordinal order within its lane. */
function reinsertRowSorted(lane: DeliveryLane, row: DeliveryRow): void {
  const idx = lane.rows.findIndex(item => item.ordinal > row.ordinal);
  if (idx < 0) lane.rows.push(row);
  else lane.rows.splice(idx, 0, row);
}

/** Re-insert a restored predecessor row in ordinal order within its lane and
 *  re-enforce the five-row projection bound (a low-ordinal restored row that
 *  falls outside the newest five is trimmed). */
function restoreDisplacedRow(view: DeliveryView, turnId: string, row: DeliveryRow): void {
  let lane = view.lanes.get(row.target);
  if (!lane) {
    lane = { parent: undefined, nextOrdinal: row.ordinal + 1, rows: [] };
    view.lanes.set(row.target, lane);
  }
  if (!lane.rows.some(item => item === row || item.turnId === turnId)) reinsertRowSorted(lane, row);
  if (lane.rows.length > DELIVERY_LANE_ROW_LIMIT) {
    lane.rows.sort((a, b) => a.ordinal - b.ordinal);
    lane.rows = lane.rows.slice(-DELIVERY_LANE_ROW_LIMIT);
  }
  // The turn's owner target moves back with the restored row so a late promote /
  // receipt resolves to this lane instead of a newer target the turn moved to
  // (review 17 P2-3).
  view.turnTargets.delete(turnId);
  view.turnTargets.set(turnId, row.target);
  while (view.turnTargets.size > DELIVERY_TURN_TARGET_LIMIT) {
    const oldest = view.turnTargets.keys().next().value;
    if (typeof oldest !== 'string') break;
    view.turnTargets.delete(oldest);
  }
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
    view = { generation, chatId: ds.chatId, sessionId: ds.session.sessionId, lanes: new Map(), turnTargets: new Map(), turnAttempts: new Map(), displacedRows: new Map(), pendingRowOwner: new Map() };
    recent.set(ds, view);
  }
  const previous = locate(view, turnId);
  if (previous && previous.row.dispatchAttempt === dispatchAttempt && previous.row.dispatchId === dispatchId) {
    // Dedup reuse: the send-boundary note already re-stamped this existing row,
    // so the pending owner correlation is consumed.
    view.pendingRowOwner.delete(turnId);
    return false;
  }
  if (previous) {
    // Preserve the displaced predecessor row so a later pre-admission rollback
    // of this newer send can restore it (P2-3).
    rememberDisplacedRow(view, turnId, previous.row);
    previous.lane.rows = previous.lane.rows.filter(row => row !== previous.row);
  } else {
    // The turn has no visible row (its prior row aged out of the five-row
    // window or was already rolled back). Any retained displacement chain is now
    // stale and must not be resurrected by a later rejection (review 17 P2-2a).
    view.displacedRows.delete(turnId);
  }
  // Bind the new row to the physical admission recorded immediately before this
  // call (performSend precedes beginDelivery). A `null` seq marks a stale
  // guard-rejected send whose row must be removable on rejection (review 20).
  const pendingOwner = view.pendingRowOwner.get(turnId);
  const ownerSeq = pendingOwner && pendingOwner.attempt === dispatchAttempt
    ? (pendingOwner.seq ?? undefined)
    : undefined;
  view.pendingRowOwner.delete(turnId);
  const lane = view.lanes.get(target) ?? { parent: ds.captureIdentity?.turnId, nextOrdinal: 1, rows: [] };
  const serial = !!message.queueAfterActiveTurn || (isCodexAppCliId(cli) && !message.codexAppSteerable && !message.codexAppSubstituteKey);
  const preview = ds.chatType === 'p2p' && displayText
    ? Array.from(displayText.replace(/\s+/gu, ' ').trim()).slice(0, 20).join('') : undefined;
  const row: DeliveryRow = {
    turnId, target, dispatchAttempt, dispatchId, serial, state: 'pending', preview,
    ...(ownerSeq !== undefined ? { admissionSeq: ownerSeq } : {}),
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
      else if (event.proofKind === 'claude_transcript_user_record') {
        // Claude Code has no synchronous steer RPC: a mid-turn folded
        // queued_command either names its ordinary host or carries explicit
        // display-only fold evidence for the background-wake promotion path,
        // which deliberately leaves absorbedIntoTurnId unset for reply routing.
        const absorbedHost = !!event.absorbedIntoTurnId && event.absorbedIntoTurnId !== event.turnId;
        const foldedIntoRunningTurn = event.claudeTranscriptFoldedIntoRunningTurn === true
          && event.absorbedIntoTurnId !== event.turnId;
        row.state = absorbedHost || foldedIntoRunningTurn ? 'acceptedInTurn' : 'startedSeparately';
      }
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
      lanes: new Map(), turnTargets: new Map(), turnAttempts: new Map(), displacedRows: new Map(), pendingRowOwner: new Map(),
    };
    recent.set(ds, view);
  }
  const seq = rememberTurnAttempt(view, turnId, attempt);
  // Correlate this send with the row beginDelivery creates immediately after
  // performSend() (production order is send-then-row). `seq === null` means the
  // stale guard refused the token, so the forthcoming row is unowned/stale.
  view.pendingRowOwner.set(turnId, { attempt, seq: seq ?? null });
  // Pair the new admission token with an already-existing projection row for
  // this same identity (e.g. a same-attempt retransmission where beginDelivery
  // dedups and keeps the row). The newest send owns the surviving row.
  if (seq !== undefined) {
    const located = locate(view, turnId);
    if (located && located.row.dispatchAttempt === attempt) located.row.admissionSeq = seq;
  }
}

/** Roll back optimistic admission state when the worker definitively rejects an
 *  attempt BEFORE admission (`turn_input_rejected { rejectedBeforeAdmission }`).
 *  The watermark was advanced at physical send, but the worker never admitted the
 *  attempt, so leaving it would fence the prior admitted attempt's valid events.
 *
 *  Correlation rules:
 *  - With an explicit per-send `seq`, remove exactly that token; an unknown seq is
 *    a no-op (never guess by identity).
 *  - With only the attempt identity (current wire), remove the OLDEST PENDING
 *    token of that identity. A token already confirmed by a queued/delivered
 *    receipt is protected: a `rejectedBeforeAdmission` cannot refer to a send the
 *    worker admitted, so a late rejection for an older attempt must not consume
 *    the original valid token (P2-1). A same-attempt retransmission token keeps
 *    the identity alive after one rejection.
 *
 *  Display rows are targeted by seq when tagged, otherwise by whether the identity
 *  still has a live token. If the rejected send owned the turn's only row, the
 *  displaced predecessor row is restored so receipts for the surviving attempt
 *  still have a row to update (P2-3). */
export function rollbackDeliveryAdmissionAttempt(
  ds: DaemonSession,
  turnId: string,
  attempt: number | undefined,
  seq?: number,
): void {
  if (!turnId?.startsWith('om_')) return;
  const view = current(ds);
  if (!view) return;
  const identity: AttemptHighWater = attempt === undefined ? ATTEMPTLESS_HIGH_WATER : attempt;
  const history = view.turnAttempts.get(turnId);

  let removedToken: AttemptAdmission | undefined;
  let removedIdx = -1;
  if (history && history.length > 0) {
    if (seq !== undefined) {
      removedIdx = history.findIndex(token => token.seq === seq);
      if (removedIdx >= 0) removedToken = history[removedIdx];
    } else {
      // FIFO among unconfirmed tokens of this identity. Confirmed tokens already
      // have a receipt and must survive a later identity-only rejection.
      removedIdx = history.findIndex(token => token.identity === identity && !token.confirmed);
      if (removedIdx >= 0) removedToken = history[removedIdx];
    }
    if (removedToken && removedIdx >= 0) history.splice(removedIdx, 1);
    if (history && history.length === 0) view.turnAttempts.delete(turnId);
  }
  const located = locate(view, turnId);
  const currentRow = located?.row;
  // No visible row: it aged out of the five-row window. Do not resurrect an
  // older displaced predecessor (review 17 P2-2a).
  if (!located || !currentRow) return;
  // The rejection names a different (usually older/deeper) attempt than the
  // turn's current row: leave the newer projection untouched.
  if (currentRow.dispatchAttempt !== attempt) return;
  // Row ownership must follow the row's admission seq, not mere identity: a
  // confirmed predecessor token of the same attempt can survive while the
  // current row belongs to a different stale re-entry being rejected (review
  // 18). A seq-tagged row stays only while its owning token is still live
  // (covers a same-attempt retransmission). If the owner was removed but another
  // token of the same identity survives (e.g. the original confirmed send when
  // only a same-attempt retrans is rejected), fall the row back to the newest
  // surviving owner instead of deleting a still-valid row (review 19). An
  // untagged matching row has no surviving-token proof and is the rejected
  // optimistic/stale row.
  if (currentRow.admissionSeq !== undefined) {
    const ownerAlive = !!history?.some(token => token.seq === currentRow.admissionSeq);
    if (ownerAlive) return;
    const fallback = [...(history ?? [])].reverse().find(token => token.identity === identity);
    if (fallback) {
      currentRow.admissionSeq = fallback.seq;
      return;
    }
  }

  // The rejected send owns the current row: remove it and restore the immediate
  // displaced predecessor.
  located.lane.rows = located.lane.rows.filter(row => row !== currentRow);
  const stack = view.displacedRows.get(turnId);
  const predecessor = stack?.pop();
  if (predecessor) restoreDisplacedRow(view, turnId, predecessor);
  if (stack && stack.length === 0) view.displacedRows.delete(turnId);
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
