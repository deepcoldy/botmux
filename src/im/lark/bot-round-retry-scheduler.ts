/**
 * Outbound confirm-card / pause-notice delivery and bounded online exponential
 * backoff retry scheduler for standalone bot-round governance.
 *
 * Kept as a cycle-free leaf above `bot-round-guard.ts` + `bot-round-confirm-card.ts`
 * + `client.ts` (zero dependency on `event-dispatcher.ts` or `bot-round-recovery.ts`),
 * so both `event-dispatcher.ts` standalone admission paths and `bot-round-recovery.ts`
 * / `daemon.ts` share one coalesced, bounded, shutdown-safe retry scheduler.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getBot } from '../../bot-registry.js';
import { resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import { localeForBot } from '../../i18n/index.js';
import {
  BOT_ROUND_GUARD_DB_FILENAME,
  getBotRoundGuardStore,
  invalidateBotRoundGuardStore,
  registerBotRoundStoreResetHook,
  type BotRoundGuardStore,
  type BotRoundReplayOutcome,
  type BotRoundTurnLiveness,
  type PairHumanResetRecord,
  type PendingOutboundNotification,
} from '../../services/bot-round-guard.js';
import { logger } from '../../utils/logger.js';
import { buildBotRoundConfirmCard, buildBotRoundPauseNoticeText } from './bot-round-confirm-card.js';
import { replyMessage } from './client.js';

export const BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS = 2_000;
export const BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS = 60_000;
export const BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS = 6;

/** Compute bounded exponential backoff delay (never busy-loops). */
export function computeBotRoundOnlineRetryDelayMs(
  attemptIndex: number,
  opts?: { baseDelayMs?: number; maxDelayMs?: number },
): number {
  const base = Math.max(10, opts?.baseDelayMs ?? BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
  const max = Math.max(base, opts?.maxDelayMs ?? BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS);
  const exp = Math.max(0, Math.min(20, Math.trunc(attemptIndex)));
  return Math.min(max, base * (2 ** exp));
}

export interface DeliverOutboundNotificationDeps {
  appId: string;
  store: BotRoundGuardStore;
  notification: PendingOutboundNotification;
  reply?: typeof replyMessage;
}

/**
 * Deliver a claimed confirm card or pause notice with a deterministic Feishu
 * idempotency UUID, marking `'sent'` on success and `'pending'` (retryable)
 * on failure without discarding held payloads.
 */
export async function deliverBotRoundOutboundNotification(
  deps: DeliverOutboundNotificationDeps,
): Promise<boolean> {
  const sendReply = deps.reply ?? replyMessage;
  const n = deps.notification;
  if (n.kind === 'confirm_card') {
    const cardJson = buildBotRoundConfirmCard({
      appId: deps.appId,
      chatId: n.chatId,
      topicKey: n.topicKey,
      peerKey: n.peerKey,
      peerName: n.peerName,
      nonce: n.nonce,
      completedRounds: n.completedRounds,
      budgetRounds: n.budgetRounds,
      continueStep: n.continueStep,
      heldCount: n.heldCount,
      locale: localeForBot(deps.appId),
    });
    const uuid = `bot-round-card:${deps.appId}:${n.nonce}`;
    try {
      const cardMsgId = await sendReply(deps.appId, n.targetMessageId, cardJson, 'interactive', n.replyInThread, uuid);
      if (cardMsgId) {
        deps.store.attachPendingCardMessageId(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce, cardMsgId);
        return true;
      }
      deps.store.markPendingCardSendFailed(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce);
      return false;
    } catch (err) {
      logger.warn(`[bot-round:${deps.appId}] confirm card send failed (kept pending for recovery): ${err}`);
      deps.store.markPendingCardSendFailed(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce);
      return false;
    }
  }

  const notice = buildBotRoundPauseNoticeText({
    peerName: n.peerName,
    peerKey: n.peerKey,
    limit: n.limit,
    locale: localeForBot(deps.appId),
  });
  const uuid = `bot-round-pause:${deps.appId}:${n.chatId}:${n.topicKey}:${n.peerKey}:${n.pauseSeq}`;
  const fence = { pauseSeq: n.pauseSeq, ownerId: n.ownerId, token: n.pauseNoticeToken };
  try {
    const receiptId = await sendReply(deps.appId, n.targetMessageId, notice, 'text', n.replyInThread, uuid);
    if (typeof receiptId === 'string' && receiptId.trim().length > 0) {
      return deps.store.markPauseNoticeSent(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    }
    deps.store.rollbackPauseNotice(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    return false;
  } catch (err) {
    logger.warn(`[bot-round:${deps.appId}] pause notice send failed (kept pending for recovery): ${err}`);
    deps.store.rollbackPauseNotice(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    return false;
  }
}

export interface BotRoundOnlineRecoveryTickResult {
  anyFailed: boolean;
  pendingRemaining: boolean;
  replayed: number;
  failed: number;
  notificationsSent: number;
}

export type BotRoundOnlineRecoveryRunner = (opts: {
  appId: string;
  dataDir: string;
  now: number;
  ownerId?: string;
  reply?: typeof replyMessage;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}) => Promise<BotRoundOnlineRecoveryTickResult>;

export interface BotRoundOnlineRecoveryTarget {
  appId: string;
  dataDir: string;
  isReady: () => boolean;
  runTick: BotRoundOnlineRecoveryRunner;
  ownerId?: string;
  reply?: typeof replyMessage;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

export interface ScheduleBotRoundOnlineRecoveryInput {
  appId: string;
  dataDir: string;
  /** Optional custom tick runner (e.g. replay + outbound + overflow drain); falls back to registered target or built-in outbound recovery. */
  runTick?: BotRoundOnlineRecoveryRunner;
  isReady?: () => boolean;
  ownerId?: string;
  reply?: typeof replyMessage;
  now?: number | (() => number);
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
}

interface SchedulerEntry {
  key: string;
  appId: string;
  dataDir: string;
  generation: number;
  closed: boolean;
  running: boolean;
  rescheduleRequested: boolean;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  nowFn: () => number;
  adHocRunner?: BotRoundOnlineRecoveryRunner;
  adHocIsReady?: () => boolean;
  ownerId?: string;
  reply?: typeof replyMessage;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

const registeredTargetsByKey = new Map<string, BotRoundOnlineRecoveryTarget>();
const schedulersByKey = new Map<string, SchedulerEntry>();
const activeTickStorage = new AsyncLocalStorage<{ key: string; active: boolean }>();
let nextGeneration = 1;

function schedulerKey(appId: string, dataDir: string): string {
  return `${appId}\0${dataDir}`;
}

function makeClockFn(now?: number | (() => number)): () => number {
  if (typeof now === 'function') return now;
  if (typeof now === 'number' && Number.isFinite(now)) {
    const baseNow = now;
    const baseReal = Date.now();
    return () => baseNow + Math.max(0, Date.now() - baseReal);
  }
  return () => Date.now();
}

/** Built-in outbound-only recovery pass used when standalone `admitBotRoundGuardIfNeeded` fails without a full daemon target registered. */
async function runDefaultOutboundRecoveryTick(opts: {
  appId: string;
  dataDir: string;
  now: number;
  ownerId?: string;
  reply?: typeof replyMessage;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}): Promise<BotRoundOnlineRecoveryTickResult> {
  if (!existsSync(join(opts.dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return { anyFailed: false, pendingRemaining: false, replayed: 0, failed: 0, notificationsSent: 0 };
  }
  let store: BotRoundGuardStore;
  try {
    store = getBotRoundGuardStore(opts.dataDir);
  } catch (err) {
    logger.warn(`[bot-round:${opts.appId}] online retry store open failed: ${err}`);
    invalidateBotRoundGuardStore(opts.dataDir);
    return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  }

  try {
    if (opts.isPairResetAuthorized) {
      store.reconcileAuthorizedPairResets({
        appId: opts.appId,
        isPairResetAuthorized: opts.isPairResetAuthorized,
        now: opts.now,
      });
    }
    const pendingOutbound = store.claimPendingOutboundNotifications({
      appId: opts.appId,
      ownerId: opts.ownerId,
      now: opts.now,
      isOwnerAlive: opts.isOwnerAlive,
      getPolicyMode: chatId => {
        try {
          return resolveGroupChatPolicy(getBot(opts.appId).config, chatId).botRounds.effective.mode;
        } catch {
          return undefined;
        }
      },
      getPolicyMaxRounds: chatId => {
        try {
          return resolveGroupChatPolicy(getBot(opts.appId).config, chatId).botRounds.effective.maxRounds;
        } catch {
          return undefined;
        }
      },
    });
    let notificationsSent = 0;
    let failed = 0;
    for (const notification of pendingOutbound) {
      const ok = await deliverBotRoundOutboundNotification({
        appId: opts.appId,
        store,
        notification,
        reply: opts.reply,
      });
      if (ok) notificationsSent += 1;
      else failed += 1;
    }
    const pendingRemaining = store.hasRetryablePendingWork(opts.appId);
    return {
      anyFailed: failed > 0,
      pendingRemaining,
      replayed: 0,
      failed,
      notificationsSent,
    };
  } catch (err) {
    logger.warn(`[bot-round:${opts.appId}] online outbound recovery tick failed: ${err}`);
    invalidateBotRoundGuardStore(opts.dataDir);
    return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  }
}

export interface BotRoundStandaloneRuntimeRegistration {
  appId: string;
  dataDir: string;
  isReady: () => boolean;
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => BotRoundReplayOutcome | Promise<BotRoundReplayOutcome>;
  ownerId?: string;
  reply?: typeof replyMessage;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

type FullRecoveryFactory = (reg: BotRoundStandaloneRuntimeRegistration) => BotRoundOnlineRecoveryRunner;
let fullRecoveryFactory: FullRecoveryFactory | null = null;

/** Registered at load time by `bot-round-recovery.ts` (cycle-free) so runtime targets run full outbound + replay + overflow recovery. */
export function setBotRoundFullRecoveryFactory(factory: FullRecoveryFactory): void {
  fullRecoveryFactory = factory;
}

/** Register a standalone dispatcher runtime so online retries cover outbound cards/notices, approved replays, and overflow drains. */
export function registerBotRoundStandaloneRuntime(reg: BotRoundStandaloneRuntimeRegistration): void {
  registerBotRoundOnlineRecoveryTarget({
    appId: reg.appId,
    dataDir: reg.dataDir,
    isReady: reg.isReady,
    runTick: async opts => {
      if (fullRecoveryFactory) {
        return fullRecoveryFactory(reg)(opts);
      }
      return runDefaultOutboundRecoveryTick(opts);
    },
    ownerId: reg.ownerId,
    reply: reg.reply,
    isOwnerAlive: reg.isOwnerAlive,
    isTurnActive: reg.isTurnActive,
    isPairResetAuthorized: reg.isPairResetAuthorized,
  });
}

/** Register the live runtime/daemon recovery target for `(appId, dataDir)` (standalone mode). */
export function registerBotRoundOnlineRecoveryTarget(target: BotRoundOnlineRecoveryTarget): void {
  registeredTargetsByKey.set(schedulerKey(target.appId, target.dataDir), target);
}

/** Unregister a runtime/daemon target and immediately cancel any scheduled retry timer for it. */
export function unregisterBotRoundOnlineRecoveryTarget(appId: string, dataDir: string): void {
  const key = schedulerKey(appId, dataDir);
  registeredTargetsByKey.delete(key);
  stopBotRoundOnlineRecovery(appId, dataDir);
}

/** Stop and cancel any pending online retry timer for `(appId, dataDir)`. */
export function stopBotRoundOnlineRecovery(appId: string, dataDir: string): void {
  const key = schedulerKey(appId, dataDir);
  const entry = schedulersByKey.get(key);
  if (!entry) return;
  entry.closed = true;
  entry.rescheduleRequested = false;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  schedulersByKey.delete(key);
}

/** Stop all online retry schedulers and clear registered targets (shutdown & test cleanup). */
export function stopAllBotRoundOnlineRecovery(): void {
  for (const entry of schedulersByKey.values()) {
    entry.closed = true;
    entry.rescheduleRequested = false;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }
  schedulersByKey.clear();
  registeredTargetsByKey.clear();
}

registerBotRoundStoreResetHook(stopAllBotRoundOnlineRecovery);

/** Diagnostic helper for tests to verify bounded cleanup (zero leaked timers). */
export function getBotRoundOnlineRetryPendingCountForTest(appId?: string, dataDir?: string): number {
  if (appId && dataDir) {
    const entry = schedulersByKey.get(schedulerKey(appId, dataDir));
    return entry && !entry.closed && entry.timer !== null ? 1 : 0;
  }
  let count = 0;
  for (const entry of schedulersByKey.values()) {
    if (!entry.closed && entry.timer !== null) count += 1;
  }
  return count;
}

function armTimer(entry: SchedulerEntry): void {
  if (entry.closed || entry.timer !== null) return;
  if (entry.attempts >= entry.maxAttempts) {
    schedulersByKey.delete(entry.key);
    return;
  }
  const delayMs = computeBotRoundOnlineRetryDelayMs(entry.attempts, {
    baseDelayMs: entry.baseDelayMs,
    maxDelayMs: entry.maxDelayMs,
  });
  const expectedGen = entry.generation;
  const timer = setTimeout(() => {
    entry.timer = null;
    if (entry.closed || schedulersByKey.get(entry.key)?.generation !== expectedGen) return;
    void executeRetryTick(entry, expectedGen);
  }, delayMs);
  timer.unref?.();
  entry.timer = timer;
}

async function executeRetryTick(entry: SchedulerEntry, expectedGen: number): Promise<void> {
  if (entry.closed || entry.running) return;
  if (schedulersByKey.get(entry.key)?.generation !== expectedGen) return;

  const target = registeredTargetsByKey.get(entry.key);
  const isReady = target?.isReady ?? entry.adHocIsReady ?? (() => true);
  entry.running = true;
  entry.rescheduleRequested = false;
  let result: BotRoundOnlineRecoveryTickResult = {
    anyFailed: false,
    pendingRemaining: false,
    replayed: 0,
    failed: 0,
    notificationsSent: 0,
  };
  const tickToken = { key: entry.key, active: true };
  try {
    if (!isReady()) {
      result = { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
    } else if (!existsSync(join(entry.dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
      result = { anyFailed: false, pendingRemaining: false, replayed: 0, failed: 0, notificationsSent: 0 };
    } else {
      const runner = entry.adHocRunner ?? target?.runTick ?? runDefaultOutboundRecoveryTick;
      result = await activeTickStorage.run(tickToken, () => runner({
        appId: entry.appId,
        dataDir: entry.dataDir,
        now: entry.nowFn(),
        ownerId: entry.ownerId ?? target?.ownerId,
        reply: entry.reply ?? target?.reply,
        isOwnerAlive: entry.isOwnerAlive ?? target?.isOwnerAlive,
        isTurnActive: entry.isTurnActive ?? target?.isTurnActive,
        isPairResetAuthorized: entry.isPairResetAuthorized ?? target?.isPairResetAuthorized,
      }));
    }
  } catch (err) {
    logger.warn(`[bot-round:${entry.appId}] online retry tick threw: ${err}`);
    result = { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  } finally {
    tickToken.active = false;
    entry.running = false;
  }

  if (entry.closed || schedulersByKey.get(entry.key)?.generation !== expectedGen) {
    return;
  }

  if (result.anyFailed || result.pendingRemaining) {
    // Advance bounded backoff count on failure/remaining pending work (never busy-loop!).
    entry.attempts += 1;
    if (entry.attempts >= entry.maxAttempts) {
      if (entry.rescheduleRequested) {
        // A genuine external new recovery request arrived while this final attempt
        // was in flight and coalesced onto this entry: start a fresh bounded
        // backoff generation for that new request (self-reentrant calls during
        // the tick never set `rescheduleRequested`, preventing infinite renewal).
        entry.rescheduleRequested = false;
        entry.generation = nextGeneration++;
        entry.attempts = 0;
        armTimer(entry);
        return;
      }
      logger.warn(
        `[bot-round:${entry.appId}] online recovery reached max retries (${entry.maxAttempts}); `
        + `durable pending state retained for future recovery`,
      );
      schedulersByKey.delete(entry.key);
      return;
    }
    armTimer(entry);
    return;
  }

  if (entry.rescheduleRequested) {
    entry.rescheduleRequested = false;
    entry.generation = nextGeneration++;
    entry.attempts = 0;
    armTimer(entry);
    return;
  }

  // Fully settled with zero remaining retryable work -> clean up completely.
  schedulersByKey.delete(entry.key);
}

/**
 * Schedule (or coalesce onto) a bounded exponential-backoff online recovery
 * retry for `(appId, dataDir)` after a standalone transient failure of confirm
 * card delivery, pause notice delivery, or approved message replay.
 */
export function scheduleBotRoundOnlineRecovery(input: ScheduleBotRoundOnlineRecoveryInput): boolean {
  const key = schedulerKey(input.appId, input.dataDir);
  const existing = schedulersByKey.get(key);
  if (existing && !existing.closed) {
    // Coalesce onto active scheduler entry without resetting in-progress backoff
    // (updating hooks if the caller supplied richer ones such as replayMessageEvent).
    if (input.runTick) existing.adHocRunner = input.runTick;
    if (input.isReady) existing.adHocIsReady = input.isReady;
    if (input.ownerId !== undefined) existing.ownerId = input.ownerId;
    if (input.reply !== undefined) existing.reply = input.reply;
    if (input.now !== undefined) existing.nowFn = makeClockFn(input.now);
    if (input.isOwnerAlive !== undefined) existing.isOwnerAlive = input.isOwnerAlive;
    if (input.isTurnActive !== undefined) existing.isTurnActive = input.isTurnActive;
    if (input.isPairResetAuthorized !== undefined) existing.isPairResetAuthorized = input.isPairResetAuthorized;
    if (input.baseDelayMs !== undefined) existing.baseDelayMs = input.baseDelayMs;
    if (input.maxDelayMs !== undefined) existing.maxDelayMs = input.maxDelayMs;
    if (input.maxAttempts !== undefined) existing.maxAttempts = Math.max(1, input.maxAttempts);
    const activeToken = activeTickStorage.getStore();
    const isSelfReentrant = Boolean(activeToken && activeToken.active && activeToken.key === key);
    if (existing.running) {
      // Distinguish genuine external new requests arriving during an in-flight
      // tick from self-reentrant calls made by the currently running tick itself,
      // preventing persistent failures from endlessly renewing their own window.
      if (!isSelfReentrant) {
        existing.rescheduleRequested = true;
      }
    } else if (existing.timer === null) {
      existing.attempts = 0;
      armTimer(existing);
    }
    return true;
  }

  const entry: SchedulerEntry = {
    key,
    appId: input.appId,
    dataDir: input.dataDir,
    generation: nextGeneration++,
    closed: false,
    running: false,
    rescheduleRequested: false,
    attempts: 0,
    timer: null,
    baseDelayMs: input.baseDelayMs ?? BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS,
    maxDelayMs: input.maxDelayMs ?? BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS,
    maxAttempts: Math.max(1, input.maxAttempts ?? BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS),
    nowFn: makeClockFn(input.now),
    adHocRunner: input.runTick,
    adHocIsReady: input.isReady,
    ownerId: input.ownerId,
    reply: input.reply,
    isOwnerAlive: input.isOwnerAlive,
    isTurnActive: input.isTurnActive,
    isPairResetAuthorized: input.isPairResetAuthorized,
  };
  schedulersByKey.set(key, entry);
  armTimer(entry);
  return true;
}
