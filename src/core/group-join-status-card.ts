import { createHash } from 'node:crypto';
import { effectiveBotDisplayName, getBot } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { buildGroupJoinStatusCard } from '../im/lark/card-builder.js';
import { replyMessage, sendMessage, updateMessage } from '../im/lark/client.js';
import { listSessionsStrict, updateSession } from '../services/session-store.js';
import { logger } from '../utils/logger.js';
import { privateReplyEnabled } from './private-reply.js';
import { classifyStreamingCardPostError } from './streaming-card-post-slot.js';
import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

// Re-exported for existing importers (worker-pool, PR tests); the predicate
// itself lives in the dependency-free group-join-status-turn module.
export { isGroupJoinStatusTurn } from './group-join-status-turn.js';

type GroupJoinReceipt = NonNullable<Session['pendingGroupJoinStatusCard']>;
type GroupJoinCard = NonNullable<DaemonSession['groupJoinStatusCard']>;
type GroupJoinOutcome = NonNullable<GroupJoinReceipt['outcome']>;
type Ownership = () => boolean;

export function renderGroupJoinStatus(
  ds: DaemonSession, status: Exclude<Parameters<typeof buildGroupJoinStatusCard>[1], 'working'>,
): string {
  const locale = localeForBot(ds.larkAppId);
  const bot = getBot(ds.larkAppId);
  const name = effectiveBotDisplayName(bot, t('card.group_join.assistant', undefined, locale));
  const receipt = ds.session.pendingGroupJoinStatusCard;
  return buildGroupJoinStatusCard(name, status, locale, receipt ? receipt.customBody : bot.config.groupJoinStatusCardBody);
}

/** A caller-owned UUID survives outer retries and daemon restarts. The wire
 * UUID generated inside client.ts is intentionally not exposed to its caller. */
function groupJoinStatusUuid(ds: DaemonSession, turnId: string): string {
  const preimage = JSON.stringify(['botmux.group-join-status.v1', ds.larkAppId, ds.session.sessionId, turnId]);
  return `gj_${createHash('sha256').update(preimage, 'utf8').digest('hex').slice(0, 32)}`;
}

/** The pre-send intent is the only authority that makes an ambiguous POST
 * recoverable. Callers must not start a new publication when this write fails. */
function saveGroupJoinStatusReceipt(ds: DaemonSession, receipt: Session['pendingGroupJoinStatusCard']): boolean {
  ds.session.pendingGroupJoinStatusCard = receipt;
  try {
    updateSession(ds.session);
    return true;
  } catch (error) {
    logger.warn(`[auto-start:入群] status card receipt write failed: ${String(error)}`);
    return false;
  }
}

const SETTLEMENT_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;

function scheduleGroupJoinSettlementRetry(
  ds: DaemonSession,
  card: GroupJoinCard,
  turnId: string,
  status: GroupJoinOutcome,
  owns: Ownership | undefined,
): void {
  const receipt = ds.session.pendingGroupJoinStatusCard;
  if (card.settled || card.retryTimer || !receipt
    || receipt.turnId !== turnId || receipt.uuid !== card.uuid || (owns && !owns())) return;
  const attempt = card.retryAttempts ?? 0;
  const delay = SETTLEMENT_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return;
  card.retryAttempts = attempt + 1;
  card.retryTimer = setTimeout(() => {
    card.retryTimer = undefined;
    void settleGroupJoinStatus(ds, turnId, status, owns);
  }, delay);
  // A cosmetic card retry must never keep a CLI/test process alive by itself.
  card.retryTimer.unref?.();
}

export function forgetGroupJoinStatusReceipt(
  ds: DaemonSession,
  messageId: string,
  expected?: { turnId: string; uuid?: string },
): void {
  const receipt = ds.session.pendingGroupJoinStatusCard;
  if (!receipt) return;
  if (expected) {
    // messageId persistence itself may have failed after a successful POST.
    // Turn/UUID prove this is still the same intent; a missing id is therefore
    // clearable once its terminal PATCH has been confirmed.
    if (receipt.turnId !== expected.turnId || receipt.uuid !== expected.uuid) return;
    if (receipt.messageId !== undefined && receipt.messageId !== messageId) return;
  } else if (receipt.messageId !== messageId) return;
  // Restart alignment has no live card object. Retain a settled in-memory
  // tombstone so a late terminal for this same turn still cannot post ordinary
  // streaming/terminal UI. A newer turn has a different id and is unaffected.
  if (!ds.groupJoinStatusCard) {
    ds.groupJoinStatusCard = {
      turnId: receipt.turnId,
      ...(receipt.uuid ? { uuid: receipt.uuid } : {}),
      ...(receipt.outcome ? { outcome: receipt.outcome } : {}),
      settled: true,
    };
  } else if (ds.groupJoinStatusCard.turnId === receipt.turnId) ds.groupJoinStatusCard.settled = true;
  saveGroupJoinStatusReceipt(ds, undefined);
}

/** Publish once per in-memory card, with one same-UUID reconciliation retry for
 * a commit-unknown failure. An existing durable intent proves that publication
 * was authorized before any later private-reply configuration change. */
export function publishGroupJoinStatus(
  ds: DaemonSession,
  turnId: string | undefined,
  owns?: Ownership,
): void {
  turnId ??= ds.groupJoinStatusCard?.turnId ?? ds.session.pendingGroupJoinStatusCard?.turnId;
  const persisted = ds.session.pendingGroupJoinStatusCard;
  if (!turnId || (privateReplyEnabled(ds.session) && !persisted)) return;
  let card = ds.groupJoinStatusCard;
  if (!card && persisted?.turnId === turnId) {
    card = ds.groupJoinStatusCard = { turnId };
  }
  if (!card || card.turnId !== turnId || card.delivery || card.settled) return;
  if (persisted && persisted.turnId !== turnId) return;
  if (persisted?.messageId) {
    if (persisted.outcome) void settleGroupJoinStatus(ds, turnId, persisted.outcome, owns);
    return;
  }

  const bot = getBot(ds.larkAppId);
  const customBody = persisted?.customBody ?? bot.config.groupJoinStatusCardBody;
  const receipt: GroupJoinReceipt = {
    ...persisted,
    turnId,
    uuid: persisted?.uuid ?? groupJoinStatusUuid(ds, turnId),
    ...(customBody ? { customBody } : {}),
  };
  if (!saveGroupJoinStatusReceipt(ds, receipt)) return;
  card.uuid = receipt.uuid;
  const locale = localeForBot(ds.larkAppId);
  const botName = effectiveBotDisplayName(bot, t('card.group_join.assistant', undefined, locale));
  const content = buildGroupJoinStatusCard(botName, 'working', locale, customBody);
  const beforeWrite = owns ? () => {
    if (!owns()) throw new Error('Group-join status card publication is no longer owned');
  } : undefined;
  const post = (): Promise<string> => turnId.startsWith('om_')
    ? replyMessage(ds.larkAppId, turnId, content, 'interactive', true, receipt.uuid,
      undefined, beforeWrite ? { beforeWrite } : undefined)
    : sendMessage(ds.larkAppId, ds.chatId, content, 'interactive', receipt.uuid,
      undefined, beforeWrite ? { beforeWrite } : undefined);

  let commitUnknownRetries = 0;
  const delivery = (async (): Promise<string> => {
    for (;;) {
      try {
        return await post();
      } catch (error) {
        if (!classifyStreamingCardPostError(error).mayHaveCommitted || commitUnknownRetries >= 1) throw error;
        commitUnknownRetries += 1;
        logger.warn(`[auto-start:入群] status card POST outcome unknown; retrying with its durable UUID`);
      }
    }
  })().then(messageId => {
    const current = ds.session.pendingGroupJoinStatusCard;
    // A late response may land after close. Persist its identity regardless of
    // lifecycle, but never resurrect an intent that was already retired.
    if (messageId && current?.turnId === turnId && current.uuid === receipt.uuid) {
      saveGroupJoinStatusReceipt(ds, { ...current, messageId });
    }
    return messageId;
  }).catch(error => {
    logger.warn(`[auto-start:入群] status card send failed: ${String(error)}`);
    if (ds.groupJoinStatusCard === card && !ds.session.pendingGroupJoinStatusCard?.messageId) {
      card.delivery = undefined;
    }
    return undefined;
  });
  card.delivery = delivery;
  const outcome = ds.session.pendingGroupJoinStatusCard?.outcome;
  // Avoid re-entering settleGroupJoinStatus synchronously when it invoked us
  // to resolve a durable outcome: its settlement latch is assigned below.
  if (outcome) queueMicrotask(() => void settleGroupJoinStatus(ds, turnId, outcome, owns));
}

export function settleGroupJoinStatusForTerminal(
  ds: DaemonSession,
  turnId: string | undefined,
  terminalStatus: string | undefined,
  workerGeneration: number | undefined,
): void {
  // A stale generation's terminal must not downgrade a newer worker's card.
  if (ds.session.workerGeneration !== workerGeneration) return;
  void settleGroupJoinStatus(ds, turnId, terminalStatus === 'completed' ? 'completed' : 'incomplete');
}

export function settleGroupJoinStatus(
  ds: DaemonSession,
  turnId: string | undefined,
  status: GroupJoinOutcome,
  owns?: Ownership,
): Promise<void> {
  if (!turnId || (owns && !owns())) return Promise.resolve();
  let card = ds.groupJoinStatusCard;
  const persisted = ds.session.pendingGroupJoinStatusCard;
  if (card?.settled) return Promise.resolve();
  if (card?.settlement) return card.settlement;
  if (card && card.turnId !== turnId) return Promise.resolve();
  if (!card) {
    if (persisted?.turnId !== turnId) return Promise.resolve();
    card = ds.groupJoinStatusCard = { turnId, ...(persisted?.uuid ? { uuid: persisted.uuid } : {}) };
  }
  // The in-memory outcome survives a failed outcome write. It is captured before
  // any await, so a later worker-exit/close cannot downgrade completed work.
  status = card.outcome ?? persisted?.outcome ?? status;
  card.outcome = status;
  card.uuid ??= persisted?.uuid;
  if (card.retryTimer) {
    clearTimeout(card.retryTimer);
    card.retryTimer = undefined;
  }
  // A terminal that wins the race before publication suppresses that future
  // publication. No durable intent exists yet, so there is nothing to recover.
  if (!persisted && !card.delivery) {
    card.settled = true;
    return Promise.resolve();
  }
  const liveCard: GroupJoinCard = card;
  const settlement = (async () => {
    const current = ds.session.pendingGroupJoinStatusCard;
    // Persist the terminal outcome BEFORE awaiting an uncertain/late POST. A
    // restart can then recover the message id and apply the same final status.
    if (current?.turnId === turnId && current.outcome !== status) {
      if (!saveGroupJoinStatusReceipt(ds, { ...current, outcome: status })) {
        throw new Error('Group-join status outcome persistence failed');
      }
    }
    if (!ds.session.pendingGroupJoinStatusCard?.messageId && !liveCard.delivery) {
      publishGroupJoinStatus(ds, turnId, owns);
    }
    const messageId = ds.session.pendingGroupJoinStatusCard?.messageId
      ?? (liveCard.delivery ? await liveCard.delivery : undefined);
    if (!messageId) return;
    const content = renderGroupJoinStatus(ds, status);
    if (owns) {
      await updateMessage(ds.larkAppId, messageId, content, {
        beforeWrite: () => {
          if (!owns()) throw new Error('Group-join status card settlement is no longer owned');
        },
      });
    } else {
      await updateMessage(ds.larkAppId, messageId, content);
    }
    liveCard.settled = true;
    forgetGroupJoinStatusReceipt(ds, messageId, { turnId, uuid: liveCard.uuid });
  })().catch(error => {
    logger.warn(`[auto-start:入群] status card update failed: ${String(error)}`);
  }).finally(() => {
    liveCard.settlement = undefined;
    // Both live and closed cards get bounded autonomous retries. Exhaustion
    // leaves the durable receipt for the next daemon startup instead of lying
    // that the terminal PATCH was confirmed.
    if (!liveCard.settled) scheduleGroupJoinSettlementRetry(ds, liveCard, turnId, status, owns);
  });
  liveCard.settlement = settlement;
  return settlement;
}

function storedClosedSessionAsDaemon(session: Session, larkAppId: string): DaemonSession {
  return {
    session,
    larkAppId,
    chatId: session.chatId,
    chatType: session.chatType,
    scope: session.scope ?? 'thread',
  } as DaemonSession;
}

/** Closed sessions are not in activeSessionsRegistry, but their public cards
 * still owe a terminal PATCH. Scan the owned durable store independently of
 * active restore and keep each receipt until that write has been confirmed. */
export async function reconcileClosedGroupJoinStatusCards(larkAppId: string): Promise<void> {
  let sessions: Session[];
  try {
    sessions = listSessionsStrict();
  } catch (error) {
    logger.warn(`[auto-start:入群] closed-card recovery could not read sessions: ${String(error)}`);
    return;
  }
  const candidates = sessions.filter(session => session.status === 'closed'
    && session.pendingGroupJoinStatusCard
    && (!session.larkAppId || session.larkAppId === larkAppId));
  for (let offset = 0; offset < candidates.length; offset += 4) {
    const results = await Promise.allSettled(candidates.slice(offset, offset + 4).map(async session => {
      const receipt = session.pendingGroupJoinStatusCard!;
      const ds = storedClosedSessionAsDaemon(session, larkAppId);
      const owns = (): boolean => {
        const current = ds.session.pendingGroupJoinStatusCard;
        return ds.session.status === 'closed'
          && current?.turnId === receipt.turnId && current.uuid === receipt.uuid;
      };
      await settleGroupJoinStatus(ds, receipt.turnId, receipt.outcome ?? 'incomplete', owns);
    }));
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn(`[auto-start:入群] closed-card recovery failed: ${String(result.reason)}`);
      }
    }
  }
}
