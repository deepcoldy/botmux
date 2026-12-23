import type { DaemonSession } from './types.js';
import type { TurnTerminalReceiptKind } from '../im/lark/card-builder.js';

const MAX_TRACKED_TURNS = 16;

export type ExternalAuthorizationWaitOutcome = 'authorized' | 'completed';
export interface ExternalAuthorizationWaitCard { turnId: string; messageId: string }

function trimMap<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKED_TURNS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function trimSet(set: Set<string>): void {
  while (set.size > MAX_TRACKED_TURNS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function beginExternalAuthorizationWait(
  ds: DaemonSession,
  turnIds: readonly string[],
  cards: readonly ExternalAuthorizationWaitCard[] = [],
): void {
  const waiting = ds.authorizationWaitTurns ?? (ds.authorizationWaitTurns = new Set());
  for (const turnId of turnIds) {
    waiting.add(turnId);
    ds.authorizationWaitSettled?.delete(turnId);
  }
  trimSet(waiting);
  if (cards.length) {
    const known = ds.authorizationWaitCards ?? (ds.authorizationWaitCards = new Map());
    for (const card of cards) if (turnIds.includes(card.turnId)) known.set(card.turnId, card.messageId);
    trimMap(known);
  }
}

export function externalAuthorizationTerminalReceiptKindFor(
  ds: Pick<DaemonSession, 'authorizationWaitTurns' | 'authorizationWaitSettled'>,
  turnId: string,
  base: TurnTerminalReceiptKind,
): TurnTerminalReceiptKind {
  if (ds.authorizationWaitTurns?.has(turnId)) return 'awaiting_authorization';
  return ds.authorizationWaitSettled?.get(turnId) ?? base;
}

export function recordExternalAuthorizationWaitCard(
  ds: DaemonSession,
  turnId: string,
  messageId: string,
): ExternalAuthorizationWaitOutcome | undefined {
  const known = ds.authorizationWaitCards ?? (ds.authorizationWaitCards = new Map());
  known.set(turnId, messageId);
  trimMap(known);
  if (ds.authorizationWaitTurns?.has(turnId)) return undefined;
  known.delete(turnId);
  return ds.authorizationWaitSettled?.get(turnId) ?? 'completed';
}

export function endExternalAuthorizationWait(
  ds: DaemonSession,
  turnIds: readonly string[],
  outcome: ExternalAuthorizationWaitOutcome,
): Array<ExternalAuthorizationWaitCard & { kind: ExternalAuthorizationWaitOutcome }> {
  const settled = ds.authorizationWaitSettled ?? (ds.authorizationWaitSettled = new Map());
  const cards: Array<ExternalAuthorizationWaitCard & { kind: ExternalAuthorizationWaitOutcome }> = [];
  for (const turnId of turnIds) {
    const result = settled.get(turnId) === 'authorized' ? 'authorized' : outcome;
    settled.set(turnId, result);
    ds.authorizationWaitTurns?.delete(turnId);
    const messageId = ds.authorizationWaitCards?.get(turnId);
    if (messageId) {
      ds.authorizationWaitCards!.delete(turnId);
      cards.push({ turnId, messageId, kind: result });
    }
  }
  trimMap(settled);
  return cards;
}

export type ExternalAuthorizationWaitCardObserver = (ds: DaemonSession, card: ExternalAuthorizationWaitCard) => void;
let observer: ExternalAuthorizationWaitCardObserver | undefined;
export function setExternalAuthorizationWaitCardObserver(next: ExternalAuthorizationWaitCardObserver | undefined): void {
  observer = next;
}
export function notifyExternalAuthorizationWaitCard(ds: DaemonSession, card: ExternalAuthorizationWaitCard): void {
  try { observer?.(ds, card); } catch { /* durable retry remains best effort */ }
}
