import type { Session, TrustedCaller } from '../types.js';
import {
  pickTurnReplyTarget,
  registryEntryProvesHumanSender,
  registryTurnMayAuthenticateHuman,
} from './reply-target.js';

export type TaskContinuationSourceRegistry = Pick<Session,
  | 'status'
  | 'replyTargets'
  | 'currentReplyTarget'
  | 'quoteTargetId'
  | 'quoteTargetSenderOpenId'
  | 'ordinaryTurnRecovery'
  | 'failedTurnRecovery'
  | 'readonlyTaskContinuation'
  | 'turnReplyContexts'>;

/** The daemon-owned registry evidence a replacement worker needs to reassess a
 * continuation recovered from its predecessor's journal. Do not send the whole
 * session: only the exact fields read by taskContinuationSourceOpenId cross IPC. */
export function snapshotTaskContinuationSourceRegistry(session: Session): TaskContinuationSourceRegistry {
  return {
    status: session.status,
    replyTargets: session.replyTargets,
    currentReplyTarget: session.currentReplyTarget,
    quoteTargetId: session.quoteTargetId,
    quoteTargetSenderOpenId: session.quoteTargetSenderOpenId,
    ordinaryTurnRecovery: session.ordinaryTurnRecovery,
    failedTurnRecovery: session.failedTurnRecovery,
    readonlyTaskContinuation: session.readonlyTaskContinuation,
    turnReplyContexts: session.turnReplyContexts,
  };
}

/** Return the exact human who opened a source turn, or fail closed. The
 * daemon-owned per-turn registry is the authority; session owner and any later
 * cross-chat responder are deliberately irrelevant. */
export function taskContinuationSourceOpenId(
  session: TaskContinuationSourceRegistry,
  sourceTurnId: string,
): string | undefined {
  if (session.status !== 'active' || !registryTurnMayAuthenticateHuman(session, sourceTurnId)) {
    return undefined;
  }
  const target = pickTurnReplyTarget(session, sourceTurnId);
  return registryEntryProvesHumanSender(target) ? target.senderOpenId : undefined;
}

/** Reassess a journaled continuation against the daemon's current source-turn
 * registry before it re-enters a successor worker's queue. The body and its
 * serial constraint survive even when the old continuation identity does not:
 * stripping only that nested grant leaves an ordinary peer-bot serial input. */
export function revalidateRestoredTaskContinuation<T extends {
  queueAfterActiveTurn?: true;
  trustedCaller?: TrustedCaller;
}>(
  input: T,
  context: {
    sessionId: string;
    larkAppId: string;
    sourceRegistry?: TaskContinuationSourceRegistry;
  },
): T {
  const caller = input.trustedCaller;
  const continuation = caller?.taskContinuation;
  if (!caller || !continuation) return input;
  const sourceOpenId = context.sourceRegistry && typeof continuation.sourceTurnId === 'string'
    ? taskContinuationSourceOpenId(context.sourceRegistry, continuation.sourceTurnId)
    : undefined;
  const valid = caller.senderType === 'bot'
    && continuation.sourceSessionId === context.sessionId
    && continuation.appId === context.larkAppId
    && sourceOpenId !== undefined
    && continuation.openId === sourceOpenId;
  if (valid) return input.queueAfterActiveTurn === true ? input : { ...input, queueAfterActiveTurn: true };
  const trustedCaller = { ...caller };
  delete trustedCaller.taskContinuation;
  return { ...input, queueAfterActiveTurn: true, trustedCaller };
}

/** Attach an independently scoped continuation principal while preserving the
 * immediate bot caller for routing and audit. Both identities must be
 * host-attested and agree with the exact source-turn registry entry. */
export function buildTaskContinuationCaller(input: {
  rawCaller: TrustedCaller | undefined;
  sourcePrincipal: TrustedCaller | undefined;
  larkAppId: string;
  sourceSession: Pick<Session,
    | 'sessionId'
    | 'status'
    | 'replyTargets'
    | 'currentReplyTarget'
    | 'quoteTargetId'
    | 'quoteTargetSenderOpenId'
    | 'ordinaryTurnRecovery'
    | 'failedTurnRecovery'
    | 'readonlyTaskContinuation'
    | 'turnReplyContexts'>;
  sourceTurnId: string;
}): TrustedCaller | undefined {
  const { rawCaller, sourcePrincipal, larkAppId, sourceSession, sourceTurnId } = input;
  const sourceOpenId = taskContinuationSourceOpenId(sourceSession, sourceTurnId);
  if (!sourceOpenId
    || rawCaller?.senderType !== 'bot'
    || sourcePrincipal?.senderType !== 'user'
    || sourcePrincipal.requestLarkAppId !== larkAppId
    || sourcePrincipal.requestUserOpenId !== sourceOpenId) {
    return undefined;
  }
  return {
    ...rawCaller,
    taskContinuation: {
      appId: larkAppId,
      openId: sourceOpenId,
      ...(sourcePrincipal.requestUserUnionId
        ? { unionId: sourcePrincipal.requestUserUnionId }
        : {}),
      sourceSessionId: sourceSession.sessionId,
      sourceTurnId,
    },
  };
}

/** A durable queued head owns its activation identity. The new cross-chat
 * reply is already frozen as a separate tail entry, so its continuation must
 * not be copied onto that older head. Ordinary callers retain the historical
 * refork behaviour; this only narrows the new continuation channel. */
export function reforkActivationTrustedCaller(input: {
  threadCaller: TrustedCaller | undefined;
  continuationCaller: TrustedCaller | undefined;
  queuedHasDurableTail: boolean;
}): TrustedCaller | undefined {
  return input.threadCaller
    ?? (input.queuedHasDurableTail ? undefined : input.continuationCaller);
}
