import { createHash } from 'node:crypto';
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
 * Stable per-turn/per-destination ledger key prefix. It depends only on the
 * logical turn and destination (not content or the transport uuid), so
 * settlement can enumerate this turn's receipts for a target.
 */
export function scheduleResultTargetKeyPrefix(turnId: string, target: ScheduleResultTarget): string {
  return `schedule-result:${shortHash(turnId)}:${shortHash(`${target.kind}:${target.id}`)}`;
}

/**
 * Full ledger turn key for one result publication. Different content within
 * one turn (e.g. a progress note and the final answer) gets distinct records,
 * while a retry of the same content even with a fresh transport uuid converges
 * on the same receipt.
 */
export function scheduleResultTargetTurnId(
  turnId: string,
  target: ScheduleResultTarget,
  contentIdentity: string,
): string {
  return `${scheduleResultTargetKeyPrefix(turnId, target)}:${shortHash(contentIdentity, 12)}`;
}
