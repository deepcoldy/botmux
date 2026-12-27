/**
 * Live receiver-side re-verification and automatic recovery for co-hosted
 * approved held messages (`bot_round_held_messages.approved = 1`).
 *
 * Shared by BOTH:
 *  - daemon startup recovery (`src/daemon.ts`, immediately after the event
 *    dispatcher wires `handlers.replayMessageEvent`), and
 *  - live cross-daemon IPC wakeup (`POST /api/bot-round-replay`).
 *
 * Because SQLite `BEGIN IMMEDIATE` serializes `claimApprovedHeldMessages`,
 * concurrent startup recovery, IPC wakeups, and repeated restarts deliver each
 * still-valid approved message strictly at-most-once while rejecting expired,
 * revoked, blocked, paused, stopped, or human-reset rows.
 */
import { getBot } from '../../bot-registry.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import { readBotAdminUnions } from '../../services/bot-admin-unions-store.js';
import {
  getBotRoundGuardStore,
  type ApprovedHeldMessageDecision,
  type ApprovedHeldMessageMeta,
  type BotRoundGuardStore,
} from '../../services/bot-round-guard.js';
import { getSessionGroup } from '../../services/session-groups-store.js';
import { logger } from '../../utils/logger.js';
import { evaluateBotTalk } from './event-dispatcher.js';

export interface EvaluateApprovedBotRoundRowDeps {
  dataDir: string;
}

/**
 * Re-verify live receiver authorization, policy, and payload isolation for an
 * `approved = 1` peer held message before allowing replay.
 */
export function evaluateApprovedBotRoundReplayRow(
  meta: ApprovedHeldMessageMeta,
  deps: EvaluateApprovedBotRoundRowDeps,
): ApprovedHeldMessageDecision {
  let bot: ReturnType<typeof getBot>;
  try {
    bot = getBot(meta.appId);
  } catch {
    return 'drop';
  }
  if (!bot || bot.config.apiOnly === true || isBotEntryDisabled(bot.config)) {
    return 'drop';
  }
  if (getSessionGroup(meta.chatId)) {
    return 'drop';
  }

  // Enforce strict payload-to-row chat & message isolation.
  const payload = meta.payload as {
    sender?: { sender_type?: unknown; sender_id?: { open_id?: unknown; union_id?: unknown; app_id?: unknown } };
    message?: { chat_id?: unknown; message_id?: unknown };
  } | null | undefined;
  const msgChatId = typeof payload?.message?.chat_id === 'string' ? payload.message.chat_id : undefined;
  const msgId = typeof payload?.message?.message_id === 'string' ? payload.message.message_id : undefined;
  if (!msgChatId || msgChatId !== meta.chatId || !msgId || msgId !== meta.messageId) {
    return 'drop';
  }

  const policy = resolveGroupChatPolicy(bot.config, meta.chatId);
  const roundMode = policy.botRounds.effective.mode;
  // Policy switched to `pause` while offline -> never replay & revert offline budget/exempt bump.
  if (roundMode === 'pause') {
    return 'drop_and_revert_grant';
  }

  // In `confirm` mode, re-verify that the human who approved on the sibling bot
  // is STILL authorized on THIS receiver bot right now (catches revoked admin,
  // newly added blockedUsers, or per-chat reverse override to humans='restricted').
  if (roundMode === 'confirm') {
    const hasBlockedUsers = Boolean(bot.config.blockedUsers?.length || bot.resolvedBlockedUsers?.length);
    let approverStillAuthorized = false;
    if (meta.approvedByUnionId) {
      const adminUnions = readBotAdminUnions(deps.dataDir, meta.appId, bot.config.allowedUsers);
      if (adminUnions?.admins.has(meta.approvedByUnionId)) {
        approverStillAuthorized = true;
      }
    }
    if (!approverStillAuthorized && policy.humans.effective === 'open' && !hasBlockedUsers) {
      approverStillAuthorized = true;
    }
    if (!approverStillAuthorized) {
      return 'drop_and_revert_grant';
    }
  }

  // Re-verify that the sending bot is STILL authorized to talk in this group
  // (catches sender bot added to blockedUsers or `bots` switched back to restricted).
  const senderOpenId = typeof payload?.sender?.sender_id?.open_id === 'string'
    ? payload.sender.sender_id.open_id
    : undefined;
  const senderUnionId = typeof payload?.sender?.sender_id?.union_id === 'string'
    ? payload.sender.sender_id.union_id
    : undefined;
  const senderAppId = typeof payload?.sender?.sender_id?.app_id === 'string'
    ? payload.sender.sender_id.app_id
    : undefined;
  if (!senderOpenId && !senderUnionId && !senderAppId) {
    return 'drop';
  }
  const talk = evaluateBotTalk(meta.appId, meta.chatId, senderOpenId, senderUnionId, senderAppId);
  if (!talk.allowed) {
    return 'drop';
  }

  return 'allow';
}

export interface RecoverApprovedBotRoundHeldMessagesInput {
  appId: string;
  dataDir: string;
  nonce?: string;
  store?: BotRoundGuardStore;
  /** Must return true only when the receiver can genuinely dispatch `replayMessageEvent`. */
  isReady: () => boolean;
  replayMessageEvent: (payload: unknown) => void;
  now?: number;
}

export interface RecoverApprovedBotRoundHeldMessagesResult {
  ready: boolean;
  claimed: number;
  replayed: number;
}

/**
 * Atomically validate, claim, and dispatch approved held messages for `appId`.
 * Leaves rows untouched in SQLite when `isReady()` is false so early IPC calls
 * or unready boot phases never drop approved messages.
 */
export function recoverApprovedBotRoundHeldMessages(
  input: RecoverApprovedBotRoundHeldMessagesInput,
): RecoverApprovedBotRoundHeldMessagesResult {
  if (!input.isReady()) {
    return { ready: false, claimed: 0, replayed: 0 };
  }
  const store = input.store ?? getBotRoundGuardStore(input.dataDir);
  const payloads = store.claimApprovedHeldMessages(input.appId, input.nonce, {
    now: input.now,
    evaluateRow: meta => evaluateApprovedBotRoundReplayRow(meta, { dataDir: input.dataDir }),
  });
  let replayed = 0;
  for (const payload of payloads) {
    try {
      input.replayMessageEvent(payload);
      replayed += 1;
    } catch (err) {
      logger.warn(
        `[bot-round:${input.appId}] approved held message replay failed: `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { ready: true, claimed: payloads.length, replayed };
}
