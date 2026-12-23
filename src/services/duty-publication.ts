import { createHash } from 'node:crypto';
import type { FrozenSessionReplyTarget } from '../types.js';

export function canonicalDutyPublicationTarget(
  target: FrozenSessionReplyTarget | undefined,
): [string, string] | undefined {
  return target
    ? [target.mode, target.mode === 'plain' ? target.chatId : target.rootMessageId]
    : undefined;
}

export function dutyPublicationTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** One provider idempotency key shared by agent-authorized and operator-manual
 * publication of the same answer. Canonical target fields avoid JSON key-order
 * differences between the worker origin and the persisted dashboard record. */
export function dutyPublicationUuid(
  appId: string,
  sessionId: string,
  dispatchTurnId: string,
  target: FrozenSessionReplyTarget | undefined,
  text: string,
): string {
  const canonicalTarget = canonicalDutyPublicationTarget(target);
  return 'duty_' + createHash('sha256')
    .update(JSON.stringify([appId, sessionId, dispatchTurnId, canonicalTarget, text]))
    .digest('hex').slice(0, 32);
}
