import type { DaemonSession } from '../core/types.js';
import { isManualScheduledTurn, parseScheduledTurnId } from '../core/scheduled-turn-provenance.js';
import type { ScheduleAuthorityRecord } from './schedule-authority-store.js';
import { effectiveScheduleChatIds } from './schedule-store.js';
import type { DurableSessionRecord } from './durable-coordination.js';
import type { DurableLarkMessageClaim } from './durable-inbox-shadow.js';
import {
  parseDurablePrimarySessionRecord,
  type DurablePrimarySessionAdmission,
} from './durable-session-primary.js';

/**
 * The canonical Session has no committed admission for this turn, so no
 * provider output was attempted: the reply is known not to have been sent.
 * Distinct from delivery failures with an unknown outcome.
 */
export class DurablePrimaryOutputUncommittedError extends Error {
  override readonly name = 'DurablePrimaryOutputUncommittedError';

  /** `unavailable`: the snapshot could not be read, which may be transient;
   *  `not_admitted`: the snapshot was read and holds no admission for the turn. */
  constructor(message: string, readonly reason: 'unavailable' | 'not_admitted') {
    super(message);
  }
}

/** The canonical Session for this conversation is another logical Session, so
 * this Session may never post the turn's output. */
export class DurablePrimaryOutputForeignSessionError extends Error {
  override readonly name = 'DurablePrimaryOutputForeignSessionError';
}

/** A scheduled turn this Session may not post for: the task is gone, paused,
 * or retargeted, or the turn is no longer the live managed turn. */
export class DurableScheduledOutputUnauthorizedError extends Error {
  override readonly name = 'DurableScheduledOutputUnauthorizedError';
}

function claimFromAdmission(
  admission: DurablePrimarySessionAdmission,
): DurableLarkMessageClaim {
  return {
    eventType: admission.eventId.startsWith('im.message.updated_v1:')
      ? 'lark.im.message.updated_v1'
      : 'lark.im.message.receive_v1',
    eventId: admission.eventId,
    partitionKey: admission.partitionKey,
    larkAppId: admission.larkAppId,
    messageId: admission.messageId,
    attempts: 1,
    data: {},
  };
}

function completedOneShot(authority: ScheduleAuthorityRecord): boolean {
  return authority.state === 'completed'
    && authority.task.parsed?.kind === 'once'
    && authority.task.disabledReason === 'once_completed';
}

/**
 * Resolve the exact durable input identity used by the primary output
 * transaction. Ordinary IM turns must already have an admission. Scheduled
 * turns have no Lark inbox event, so the daemon may mint a host-only synthetic
 * claim after proving the live managed turn and its immutable authority row.
 *
 * The synthetic claim intentionally keeps the existing Lark routing envelope:
 * durable output is still delivered to a Lark Session/outbox, while its
 * messageId is the unforgeable `schedule:<taskId>:<uuid>` turn identity. It can
 * never collide with a real `om_` callback message.
 */
export function resolveDurablePrimaryOutputClaim(input: {
  current: DurableSessionRecord | undefined;
  turnId: string;
  daemonSession: Pick<DaemonSession, 'larkAppId' | 'chatId' | 'managedTurnOrigin' | 'session'>;
  authority?: ScheduleAuthorityRecord;
  /** Bridge finals are delivered after the ordered turn_terminal IPC has
   * already revoked the live origin. The worker pool freezes the exact origin
   * while handling the final_output IPC of the same worker generation. */
  frozenScheduledTurnId?: string;
  /** An authorized continuation has no Lark message of its own: its output is
   * recorded under the admission of the turn it continues. */
  continuationOfTurnId?: string;
}): DurableLarkMessageClaim {
  const taskId = parseScheduledTurnId(input.turnId);
  if (input.current) {
    const parsed = parseDurablePrimarySessionRecord(input.current);
    if (parsed.session.sessionId !== input.daemonSession.session.sessionId) {
      const scheduledSuccessor = !!taskId
        && !!input.authority
        && input.authority.task.id === taskId;
      if (parsed.session.status !== 'closed' || !scheduledSuccessor) {
        throw new DurablePrimaryOutputForeignSessionError('durable primary Session snapshot belongs to another logical Session');
      }
    } else {
      const exact = parsed.admissions.find(entry => entry.messageId === input.turnId)
        ?? (input.continuationOfTurnId
          ? parsed.admissions.find(entry => entry.messageId === input.continuationOfTurnId)
          : undefined);
      if (exact) return claimFromAdmission(exact);
    }
  }

  if (!taskId) {
    if (!input.current) {
      throw new DurablePrimaryOutputUncommittedError('durable primary Session snapshot is unavailable', 'unavailable');
    }
    throw new DurablePrimaryOutputUncommittedError(
      `durable primary Session snapshot is not committed for turn ${input.turnId}`,
      'not_admitted',
    );
  }

  const authority = input.authority;
  const task = authority?.task;
  if (!authority || !task || task.id !== taskId
      || (authority.state !== 'active' && !completedOneShot(authority)
        && !(authority.kind === 'direct' && authority.state === 'paused'
          && isManualScheduledTurn(task, input.turnId)))
      || (input.daemonSession.managedTurnOrigin?.turnId !== input.turnId
        && input.frozenScheduledTurnId !== input.turnId)
      || (task.larkAppId !== undefined && task.larkAppId !== input.daemonSession.larkAppId)
      || !effectiveScheduleChatIds(task).includes(input.daemonSession.chatId)) {
    throw new DurableScheduledOutputUnauthorizedError(
      `durable scheduled output authority is not committed for turn ${input.turnId}`,
    );
  }

  return syntheticClaim(input.daemonSession, input.turnId);
}

/** 没有飞书入站消息的轮次（如定时任务）用的合成 claim：messageId 是这一轮的合成 id。 */
export function syntheticClaim(
  daemonSession: Pick<DaemonSession, 'larkAppId' | 'chatId'>,
  turnId: string,
): DurableLarkMessageClaim {
  const larkAppId = daemonSession.larkAppId;
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:${larkAppId}:${turnId}`,
    partitionKey: `lark-message-routing:${larkAppId}:${daemonSession.chatId}`,
    larkAppId,
    messageId: turnId,
    attempts: 1,
    data: {},
  };
}
