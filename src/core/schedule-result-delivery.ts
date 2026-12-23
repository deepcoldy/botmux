import type { Session } from '../types.js';
import { config } from '../config.js';
import { sendMessage, sendUserMessage, replyMessage, getMessageChatId } from '../im/lark/client.js';
import { recordP2pForceTopicRoot } from '../services/p2p-force-topic-store.js';
import { ensureSchedulePrivateTopic } from '../services/schedule-private-topic-store.js';
import { TurnSendLedger, type TurnSendKind } from '../services/turn-send-ledger.js';
import { readScheduleResultRoute } from '../services/schedule-result-route-store.js';
import { ScheduleSendAttempt, scheduledSessionRun } from './scheduled-send.js';
import { scheduledExecutionAnchorTurnId } from './schedule-execution-target.js';
import { parseScheduledTurnId } from './scheduled-turn-id.js';
import { normalizeScheduleResultDelivery } from './schedule-result-targets.js';
import { scheduleResultTargetSerializationTurnId, scheduleResultTargetTurnId } from './schedule-result-ledger-key.js';
import { FileLockTimeoutError } from '../utils/file-lock.js';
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
  responseKind: TurnSendKind = 'final',
): Promise<string | undefined> {
  const route = scheduledResultDeliveryForTurn(session, turnId);
  if (!route) return undefined;
  if (!session.larkAppId || !turnId) throw new Error('schedule_result_identity_missing');
  const ledger = new TurnSendLedger(config.session.dataDir);
  const taskId = parseScheduledTurnId(turnId)!;
  const topicTurnId = scheduledExecutionAnchorTurnId(session, turnId);
  const targets = [...route.users.map(id => ({ kind: 'user' as const, id })),
    ...route.chats.map(id => ({ kind: 'chat' as const, id }))];
  const errors: unknown[] = [];
  const receipts: string[] = [];
  try {
    for (const target of targets) {
      // The fence identity excludes the transport uuid: that is a provider
      // idempotency value minted per destination inside the ledger, and a
      // retry that supplies a fresh uuid must still hit the same receipt.
      // Content stays in the key so distinct outputs of the same response kind
      // are separate publications. The response-kind prefix prevents progress
      // or auxiliary receipts from satisfying final settlement. Ledger kind
      // 'final' is the durable per-target receipt mechanism, not that distinction.
      const identity = JSON.stringify([turnId, msgType, content, target]);
      const targetTurnId = scheduleResultTargetTurnId(turnId, target, identity, responseKind);
      const serializationKey = { larkAppId: session.larkAppId, sessionId: session.sessionId,
        turnId: scheduleResultTargetSerializationTurnId(turnId, target) };
      const execute = (scheduleResultEventAtMs?: number) => ledger.execute({
        larkAppId: session.larkAppId!, sessionId: session.sessionId, turnId: targetTurnId,
      }, 'final', identity, async providerUuid => {
        // Recheck even after waiting on the per-destination ledger/transport gate.
        const options = { beforeWrite };
        if (target.kind === 'user' && route.position && route.position !== 'top-level') {
          // Dedicated topics outlive execution sessions. The seed identity
          // excludes title/content, so an edit or a partial-write retry cannot
          // create a second topic. Each new-topic run has its own identity.
          const topicIdentity = JSON.stringify([taskId, target.id, route.position,
            route.position === 'new-topic' ? topicTurnId : null]);
          const seedKey = { larkAppId: session.larkAppId!, sessionId: `schedule-topic-${taskId}`,
            turnId: `schedule-topic:${topicIdentity}` };
          ledger.retainFinal(seedKey);
          const topic = await ensureSchedulePrivateTopic(config.session.dataDir, {
            larkAppId: session.larkAppId!, taskId, userId: target.id, position: route.position,
            ...(route.position === 'new-topic' ? { turnId: topicTurnId } : {}),
          }, async () => (await ledger.execute(seedKey, 'final', topicIdentity,
          providerUuid => sendUserMessage(session.larkAppId!, target.id,
            route.topicTitle || '定时任务', 'text', providerUuid, undefined, options),
          { fenced: true, noSideEffect: error => !classifyStreamingCardPostError(error).mayHaveCommitted })).messageId,
          rootId => getMessageChatId(session.larkAppId!, rootId), beforeWrite);
          ledger.releaseRetainedFinal(seedKey);
          if (beforeWrite) await beforeWrite();
          recordP2pForceTopicRoot(session.larkAppId!, topic.rootId, topic.chatId, { durable: true });
          return replyMessage(session.larkAppId!, topic.rootId, content, msgType, true,
            providerUuid, undefined, { ...options, suppressHook: true });
        }
        return target.kind === 'user'
          ? sendUserMessage(session.larkAppId!, target.id, content, msgType, providerUuid, undefined, options)
          : sendMessage(session.larkAppId!, target.id, content, msgType, providerUuid, undefined,
              { ...options, suppressHook: true });
      }, {
        fenced: true, noSideEffect: error => !classifyStreamingCardPostError(error).mayHaveCommitted,
        ...(scheduleResultEventAtMs === undefined ? {} : { scheduleResultEventAtMs }),
      });
      try {
        // Only final publications need a durable cross-content order. Progress
        // and auxiliary deliveries retain their existing independent path.
        const result = responseKind === 'final'
          ? await ledger.withReceiptLock(serializationKey, async () => {
            return execute(await ledger.reserveScheduleResultEventAtMs(serializationKey));
          })
          : await execute();
        receipts.push(result.messageId);
      } catch (error) {
        if (responseKind === 'final' && error instanceof FileLockTimeoutError) {
          // The provider was never entered, but this newer local no-send outcome
          // still needs an ordered per-target record. Reusing execute keeps a
          // durable in-flight publication if persisting that rejection fails.
          try {
            await ledger.execute({ larkAppId: session.larkAppId!, sessionId: session.sessionId,
              turnId: targetTurnId }, 'final', identity, async () => { throw error; }, {
              fenced: true, noSideEffect: () => true,
              scheduleResultEventAtMs: await ledger.reserveScheduleResultEventAtMs(serializationKey),
            });
          } catch (recordError) {
            if (recordError !== error) {
              errors.push(recordError);
              // If even the ordered rejection cannot be written, retain an
              // in-flight marker so an older completed body cannot settle delivered.
              try {
                await ledger.execute({ larkAppId: session.larkAppId!, sessionId: session.sessionId,
                  turnId: targetTurnId }, 'final', identity, async () => { throw recordError; }, {
                  fenced: true, noSideEffect: () => false,
                });
              } catch { /* the durable publication, not this error, gates settlement */ }
            }
          }
        }
        errors.push(error);
      }
    }
    if (errors.length) {
      const failure = new AggregateError(errors,
        `schedule_result_delivery_failed: ${errors.length}/${targets.length} destinations`);
      if (responseKind === 'final') {
        // The automatic raw final_output path has no outer real-turn ledger or
        // CLI exit hook. Preserve the same failure observation here: ambiguous
        // provider outcomes stay unknown; definite pre-write rejections fail.
        try {
          const attempt = new ScheduleSendAttempt(config.session.dataDir, session, turnId);
          if (errors.some(error => !(error instanceof FileLockTimeoutError)
            && classifyStreamingCardPostError(error).mayHaveCommitted)) {
            attempt.providerRequestStarted();
          }
          attempt.fail(failure);
        } catch { /* observability cannot change the delivery exception */ }
      }
      throw failure;
    }
    return receipts[0];
  } finally {
    ledger.close();
  }
}
