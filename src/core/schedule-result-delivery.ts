import { createHash } from 'node:crypto';
import type { Session } from '../types.js';
import { config } from '../config.js';
import { sendMessage, sendUserMessage } from '../im/lark/client.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { readScheduleResultRoute } from '../services/schedule-result-route-store.js';
import { scheduledSessionRun } from './scheduled-send.js';
import { parseScheduledTurnId } from './scheduled-turn-id.js';
import { normalizeScheduleResultDelivery } from './schedule-result-targets.js';
import { classifyStreamingCardPostError } from './streaming-card-post-slot.js';

type ResultSession = Pick<Session, 'sessionId' | 'larkAppId' | 'chatId' | 'scheduledRun' | 'scheduledRuns' | 'scheduledResultRouting'>;

export function scheduledResultDeliveryForTurn(session: ResultSession, turnId: string | undefined) {
  const run = scheduledSessionRun(session, turnId);
  if (run && run.resultDelivery === undefined) return undefined;
  if (run?.resultDelivery && (!turnId || parseScheduledTurnId(turnId) !== run.taskId)) throw new Error('schedule_result_turn_invalid');
  if (!turnId || !parseScheduledTurnId(turnId)) return undefined;
  if (run && (run.turnId !== turnId || parseScheduledTurnId(turnId) !== run.taskId)) throw new Error('schedule_result_turn_invalid');
  const route = run?.resultDelivery ? normalizeScheduleResultDelivery(run.resultDelivery)
    : session.larkAppId ? readScheduleResultRoute(config.session.dataDir, {
      sessionId: session.sessionId, larkAppId: session.larkAppId, turnId,
    }) : undefined;
  if (route === null) return undefined;
  if (!route && !session.scheduledResultRouting) return undefined;
  if (!route) throw new Error('schedule_result_route_unavailable');
  if (!route || route.users.some(user => !user.startsWith('ou_'))) throw new Error('schedule_result_user_unresolved');
  return route;
}

/** Each destination has a durable receipt. A partial failure retries the same
 * provider UUID and skips recipients that already acknowledged this output. */
export async function sendScheduledResult(session: ResultSession, turnId: string | undefined,
  content: string, msgType: string, uuid?: string, beforeWrite?: () => void | Promise<void>,
): Promise<string | undefined> {
  const route = scheduledResultDeliveryForTurn(session, turnId);
  if (!route) return undefined;
  if (!session.larkAppId || !turnId) throw new Error('schedule_result_identity_missing');
  const ledger = new TurnSendLedger(config.session.dataDir);
  const targets = [...route.users.map(id => ({ kind: 'user' as const, id })),
    ...route.chats.map(id => ({ kind: 'chat' as const, id }))];
  const errors: unknown[] = [];
  const receipts: string[] = [];
  try {
    for (const target of targets) {
      const identity = JSON.stringify([turnId, uuid ?? null, msgType, content, target]);
      const digest = createHash('sha256').update(identity).digest('hex');
      try {
        const result = await ledger.execute({ larkAppId: session.larkAppId, sessionId: session.sessionId,
          turnId: `schedule-result:${digest}` }, 'final', identity, async providerUuid => {
          // Recheck even after waiting on the per-destination ledger/transport gate.
          const options = { beforeWrite };
          return target.kind === 'user'
            ? sendUserMessage(session.larkAppId!, target.id, content, msgType, providerUuid, undefined, options)
            : sendMessage(session.larkAppId!, target.id, content, msgType, providerUuid, undefined,
                { ...options, suppressHook: true });
        }, { fenced: true, noSideEffect: error => !classifyStreamingCardPostError(error).mayHaveCommitted });
        receipts.push(result.messageId);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, `schedule_result_delivery_failed: ${errors.length}/${targets.length} destinations`);
    return receipts[0];
  } finally {
    ledger.close();
  }
}
