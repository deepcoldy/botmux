import type { DaemonToWorker, WorkerToDaemon } from '../types.js';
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
  serial: boolean;
  writeId?: string;
  appTurnId?: string;
}

type Message = Extract<DaemonToWorker, { type: 'message' }>;
type Evidence = Extract<WorkerToDaemon, { type: 'type_ahead_queued' | 'type_ahead_delivered' |
  'type_ahead_turn_dropped' | 'type_ahead_queue_snapshot' | 'native_input_consumed' | 'turn_progress' |
  'steer_progress' | 'steer_accepted' }>
  | { type: 'promoted' | 'failed' | 'cancelled' | 'unknown'; turnId: string; dispatchAttempt?: number };

// A display cache only. Never use this bounded history to schedule, count or replay input.
const recent = new WeakMap<DaemonSession, {
  generation: number; sessionId: string; chatId: string; parent?: string; rows: DeliveryRow[];
}>();

function current(ds: DaemonSession) {
  const view = recent.get(ds);
  if (view && view.sessionId === ds.session.sessionId && view.chatId === ds.chatId
    && view.generation === ds.workerGeneration && view.generation === ds.session.workerGeneration) return view;
}

export function beginDelivery(ds: DaemonSession, message: Message, target: string, displayText?: string): boolean {
  const { turnId, dispatchAttempt, codexAppDispatchId: dispatchId } = message;
  const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  const generation = ds.workerGeneration;
  if (!turnId?.startsWith('om_') || (cli !== 'codex-app' && cli !== 'codex' && cli !== 'traex')
    || generation === undefined || generation !== ds.session.workerGeneration
    || ds.lastScreenStatus !== 'working' || ds.captureIdentity?.turnId === turnId
    || ds.adoptedFrom || ds.initConfig?.adoptMode || ds.session.backendType === 'remote-runner'
    || message.scheduledRun || message.vcMeetingImTurnOrigin || message.foreignBotInput
    || message.rerouteEnvelope || message.nativeQuestionAnswer) return false;
  const view = current(ds);
  const rows = view?.rows ?? [];
  const previous = rows.find(row => row.turnId === turnId);
  if (previous && previous.dispatchAttempt === dispatchAttempt && previous.dispatchId === dispatchId) return false;
  const serial = !!message.queueAfterActiveTurn || (cli === 'codex-app' && !message.codexAppSteerable);
  const preview = ds.chatType === 'p2p' && displayText
    ? Array.from(displayText.replace(/\s+/gu, ' ').trim()).slice(0, 20).join('') : undefined;
  const row: DeliveryRow = {
    turnId, target, dispatchAttempt, dispatchId, serial, state: 'pending', preview,
    receivedAtMs: message.enqueuedAt ?? Date.now(), ordinal: (rows.at(-1)?.ordinal ?? 0) + 1,
  };
  recent.set(ds, { generation, chatId: ds.chatId, sessionId: ds.session.sessionId,
    parent: view?.parent ?? ds.captureIdentity?.turnId,
    rows: [...rows.filter(r => r !== previous).slice(-4), row] });
  return true;
}

/** A delayed cancellation ACK must never retire a later admission of the same turn. */
export function pendingCancellation(ds: DaemonSession, turnId: string): (() => boolean) | undefined {
  const item = current(ds)?.rows.find(row => row.turnId === turnId);
  if (!item || item.state !== 'pending' || item.writeId || item.dispatchAttempt !== undefined) return;
  return () => !!current(ds)?.rows.includes(item) && !item.writeId
    && observeDelivery(ds, { type: 'cancelled', turnId });
}

export function observeDelivery(ds: DaemonSession, event: Evidence): boolean {
  const view = current(ds);
  if (!view) return false;
  if (event.type === 'type_ahead_turn_dropped' || event.type === 'type_ahead_queue_snapshot') {
    let changed = false;
    for (const item of view.rows) {
      if (!item.writeId || (event.type === 'type_ahead_turn_dropped'
        ? item.turnId !== event.turnId : event.turnIds.includes(item.turnId))) continue;
      if (item.state === 'queued' || item.state === 'written' || item.state === 'pending' || item.state === 'fallback') {
        item.state = 'unknown';
        changed = true;
      }
    }
    return changed;
  }
  const row = view.rows.find(item => item.turnId === event.turnId);
  if (event.type === 'promoted' && view.parent !== event.turnId) {
    if (row && (row.dispatchAttempt !== event.dispatchAttempt || row.state === 'acceptedInTurn')) return false;
    // The promoted head can already have aged out of this small view.
    view.rows = row ? view.rows.slice(view.rows.indexOf(row)) : view.rows.filter(item =>
      item.state === 'pending' || item.state === 'written' || item.state === 'queued' || item.state === 'fallback');
    view.parent = event.turnId;
    // Capture can move before Enter is sent. Only promote a confirmed serial write.
    if (row && (row.state === 'queued' || row.state === 'fallback')) row.state = 'startedSeparately';
    else if (row?.state === 'steering') row.state = 'unknown';
    return true;
  }
  if (!row || row.state === 'cancelled' || row.state === 'failed' || row.state === 'acceptedInTurn'
    || row.state === 'startedSeparately') return false;
  const previous = row.state;
  switch (event.type) {
    case 'type_ahead_queued':
      if (event.writeId && row.writeId === event.writeId) return false;
      row.writeId = event.writeId;
      row.appTurnId = undefined;
      row.state = 'pending';
      break;
    case 'type_ahead_delivered': {
      // Consume only the receipt the existing queue validator accepted for this write.
      const receipt = ds.typeAheadDeliveryByTurnId?.get(row.turnId);
      if (previous !== 'pending' || !receipt || !event.writeId || event.writeId !== row.writeId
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
        row.state = event.type === 'steer_accepted' ? 'acceptedInTurn'
          : event.phase === 'fallback' ? 'fallback' : 'unknown';
      }
      break;
    case 'native_input_consumed':
      if (event.dispatchAttempt !== row.dispatchAttempt) return false;
      if (event.proofKind === 'codex_rpc_turn_steer') row.state = 'acceptedInTurn';
      else if (event.proofKind === 'codex_rpc_turn_start') row.state = 'startedSeparately';
      break;
    case 'turn_progress':
      if (event.dispatchAttempt !== row.dispatchAttempt || view.parent !== row.turnId) return false;
      row.state = 'startedSeparately';
      break;
    default:
      if (event.type === 'promoted' || event.dispatchAttempt !== row.dispatchAttempt || previous !== 'pending') return false;
      row.state = event.type;
  }
  return row.state !== previous;
}

export function latestDeliveryMatches(ds: DaemonSession, turnId: string): boolean {
  return current(ds)?.rows.filter(row => row.target === ds.streamCardReplyTargetKey).at(-1)?.turnId === turnId;
}

export function deliveryRows(ds: DaemonSession): DeliveryCardRow[] | undefined {
  const view = current(ds);
  if (!view || ds.lastScreenStatus !== 'working') return;
  const rows = view.rows.filter(row => row.target === ds.streamCardReplyTargetKey);
  if (!rows.length) return;
  return rows.map(({ ordinal, receivedAtMs, state, preview }) => ({
    ordinal, receivedAtMs, state, ...(ds.chatType === 'p2p' && preview ? { preview } : {}),
  }));
}
