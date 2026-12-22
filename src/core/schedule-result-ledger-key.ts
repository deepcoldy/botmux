import { createHash } from 'node:crypto';
import type { TurnSendKind } from '../services/turn-send-ledger.js';
import type { ScheduleResultTarget } from './schedule-result-targets.js';

/**
 * Node-side ledger keys for scheduled result fan-out receipts. Kept out of
 * `schedule-result-targets.ts` because that module is imported by the browser
 * Dashboard bundle and must not pull in `node:crypto`.
 */
function shortHash(value: string, length = 16): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

/**
 * Stable per-turn/per-destination ledger key prefix. Final keeps the original
 * identity for retry compatibility; progress and auxiliary publications use
 * separate logical dimensions so their receipts can never settle a final.
 * Content and transport uuid remain outside this prefix, letting settlement
 * enumerate the actual-final receipts for one target.
 */
export function scheduleResultTargetKeyPrefix(
  turnId: string,
  target: ScheduleResultTarget,
  responseKind: TurnSendKind = 'final',
): string {
  const targetIdentity = responseKind === 'final'
    ? `${target.kind}:${target.id}` : `${responseKind}:${target.kind}:${target.id}`;
  return `schedule-result:${shortHash(turnId)}:${shortHash(targetIdentity)}`;
}

/**
 * Full ledger turn key for one result publication. Different content within
 * one turn gets distinct records, while a retry of the same content even with
 * a fresh transport uuid converges on the same receipt.
 */
export function scheduleResultTargetTurnId(
  turnId: string,
  target: ScheduleResultTarget,
  contentIdentity: string,
  responseKind: TurnSendKind = 'final',
): string {
  return `${scheduleResultTargetKeyPrefix(turnId, target, responseKind)}:${shortHash(contentIdentity, 12)}`;
}

/** Stable synthetic ledger key used only to serialize publications for one
 * turn/target. Serializing different content keys lets their durable event
 * timestamps establish a total order even when the wall clock ties or moves back. */
export function scheduleResultTargetSerializationTurnId(
  turnId: string,
  target: ScheduleResultTarget,
): string {
  return `${scheduleResultTargetKeyPrefix(turnId, target, 'final')}:serialization`;
}
