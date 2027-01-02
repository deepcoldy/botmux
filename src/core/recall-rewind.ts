/**
 * 飞书消息撤回（im.message.recalled_v1）→ 对应 agent 会话轮次处理。
 *
 * 规则：
 * - 只有真人发出、且撤回人是该消息发送者本人（或事件缺少 recall_type）的轮次才处理；
 *   被管理员/群主撤回他人消息时无法确认操作者身份，保持只写 tombstone。
 * - 尚未送到 CLI 的排队轮次：取消该轮（所有 CLI 都适用）。
 * - 已执行完的轮次：仅 Claude Code 支持上下文回退；只有撤回的是最后一轮且会话空闲时
 *   自动回退；更早的轮次只提示，不静默删除后续轮次；其他 CLI 只写 tombstone。
 * - 回退只截断对话上下文，不撤销该轮已经产生的文件/命令/消息副作用。
 */
import { logger } from '../utils/logger.js';
import { localeForBot, t } from '../i18n/index.js';
import { getBot } from '../bot-registry.js';
import { findSessionTurnIdByInboundMessage, readSessionTurnInbound, readSessionTurnNativeAnchor, type SessionTurnInbound } from '../services/session-turns.js';
import { REWIND_CHECKPOINT_LIMIT, scanClaudeTranscriptCheckpoints, type RewindCheckpoint } from './context-rewind.js';
import { isRemoteBackendSession } from './persistent-backend.js';
import { REWIND_BACKUP_RETENTION, pruneRewindBackupsBeside } from './rewind-backup-retention.js';
import { executeClaudeRewind, resolveClaudeRewindTranscript } from './session-rewind.js';
import { isSharedAdoptSession } from './shared-adopt.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { isSessionTransferring } from './worker-pool.js';
import type { QueuedWorkerTurnCancelStatus } from './worker-pool.js';
import { sessionAnchorId, type DaemonSession } from './types.js';
import { buildRewindConfirmCard } from '../im/lark/rewind-confirm-card.js';

export interface RecallRewindInput {
  larkAppId: string;
  chatId: string;
  messageId: string;
  recallType?: string;
  recallTime?: number;
}

export interface RecallRewindDeps {
  activeSessions: Map<string, DaemonSession>;
  dataDir: string;
  canOperate: (larkAppId: string, chatId: string, openId: string | undefined) => boolean;
  sendNotice: (ds: DaemonSession, text: string) => Promise<unknown> | unknown;
  sendRewindConfirmCard: (ds: DaemonSession, card: string) => Promise<unknown> | unknown;
  cancelQueuedTurn: (ds: DaemonSession, turnId: string) => Promise<QueuedWorkerTurnCancelStatus>;
  cancelDaemonQueuedTurn: (ds: DaemonSession, turnId: string) => Promise<boolean>;
  /** Schedule a bounded background retry when worker cancellation outcome is unknown. */
  retryQueuedCancel?: (ds: DaemonSession, turnId: string) => void;
  /** Global experimental switch gating all recall-triggered session actions:
   *  queued-turn cancellation, completed-turn rewind and confirm cards. */
  isRecallActionEnabled: () => boolean;
  executeRewind?: typeof executeClaudeRewind;
  getCliId?: (ds: DaemonSession) => string | undefined;
}

export type RecallRewindResult =
  | { action: 'ignored' }
  | { action: 'queued_cancelled'; sessionId: string; turnId: string }
  | { action: 'notified_earlier'; sessionId: string; turnId: string; index: number }
  | { action: 'notified_merged'; sessionId: string; turnId: string; index: number; mergedOthers: number }
  | { action: 'notified_merged_queued'; sessionId: string; turnId: string; mergedOthers?: number }
  | { action: 'notified_busy'; sessionId: string; turnId: string }
  | { action: 'notified_cancel_failed'; sessionId: string; turnId: string; reason: 'timeout' | 'delivery_failed' | 'persistence_pending' }
  | { action: 'notified_blocked'; sessionId: string; turnId: string; reason: 'compaction' | 'first_turn' | 'too_old' | 'moved' | 'failed' }
  | { action: 'rewound'; sessionId: string; turnId: string; removedBytes: number; backupPath: string };

/** The scan reads the whole transcript anyway; the limit only keeps enough tail
 *  checkpoints to find an older recalled turn and report how many turns follow it. */
const RECALL_REWIND_SCAN_LIMIT = 500;

interface SessionTurnMatch {
  ds: DaemonSession;
  turnId: string;
  senderOpenId: string;
  anchorEntryId?: string;
  current: boolean;
  /** Distinct other inbound messages coalesced into the same final turn. */
  mergedOtherCount: number;
}

function sessionHasQueuedTurn(ds: DaemonSession, turnId: string): boolean {
  return ds.pendingTurnId === turnId
    || ds.pendingRawTurnId === turnId
    || ds.pendingFollowUpTurnId === turnId
    || ds.pendingFollowUpTurnIds?.includes(turnId) === true
    || ds.pendingFollowUpInput?.turnId === turnId
    || ds.session.queuedActivationTurnId === turnId
    || ds.session.queuedActivationRawTurnId === turnId
    || ds.session.queuedActivationTail?.some(entry => entry.turnId === turnId) === true
    || ds.session.pendingRepoSetup?.turnId === turnId;
}

function sessionTurnMatch(
  ds: DaemonSession,
  dataDir: string,
  messageId: string,
): SessionTurnMatch | undefined {
  const candidates: string[] = [];
  // A message coalesced into a later final turn has its native anchor only on
  // that final turn; resolve the alias first so we never stop at the stale
  // source staging row.
  const aliasTurnId = findSessionTurnIdByInboundMessage(dataDir, ds.session.sessionId, messageId);
  if (aliasTurnId) candidates.push(aliasTurnId);
  candidates.push(messageId);
  for (const [turnId, context] of Object.entries(ds.session.turnReplyContexts ?? {})) {
    if (turnId !== messageId && context?.sourceMessageId === messageId) candidates.push(turnId);
  }
  for (const turnId of [...new Set(candidates)]) {
    const inbound = readSessionTurnInbound(dataDir, ds.session.sessionId, turnId);
    const anchor = readSessionTurnNativeAnchor(dataDir, ds.session.sessionId, turnId);
    const replyContext = ds.session.turnReplyContexts?.[turnId];
    const replyTarget = ds.session.replyTargets?.[turnId];
    const queued = sessionHasQueuedTurn(ds, turnId);
    const current = ds.currentTurnId === turnId || ds.session.currentReplyTarget?.turnId === turnId;
    if (!inbound.length && !anchor && !replyContext && !replyTarget && !queued && !current) continue;
    const inboundMessage: SessionTurnInbound | undefined = inbound.find(message => message.messageId === messageId);
    const sender = inboundMessage?.sender;
    const senderIsBot = sender
      ? sender.type === 'app' || sender.type === 'bot'
      : replyContext?.requesterIsBot === true;
    const senderOpenId = sender?.openId
      ?? replyContext?.requesterOpenId
      ?? replyTarget?.senderOpenId;
    if (!senderOpenId || senderIsBot) continue;
    const mergedOtherCount = new Set(
      inbound
        .map(message => message.messageId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== messageId),
    ).size;
    return {
      ds,
      turnId,
      senderOpenId,
      ...(anchor?.cliEntryId ? { anchorEntryId: anchor.cliEntryId } : {}),
      current,
      mergedOtherCount,
    };
  }
  return undefined;
}

function findRecallTurn(
  deps: RecallRewindDeps,
  input: RecallRewindInput,
): SessionTurnMatch | undefined {
  const matches: SessionTurnMatch[] = [];
  const seen = new Set<DaemonSession>();
  for (const ds of deps.activeSessions.values()) {
    if (seen.has(ds)) continue;
    seen.add(ds);
    if (ds.session.status !== 'active'
      || ds.larkAppId !== input.larkAppId
      || ds.chatId !== input.chatId) continue;
    const match = sessionTurnMatch(ds, deps.dataDir, input.messageId);
    if (match) matches.push(match);
  }
  if (matches.length > 1) {
    logger.warn(`[recall-rewind] ambiguous recalled message ${input.messageId.substring(0, 12)} matched ${matches.length} sessions; ignoring`);
    return undefined;
  }
  return matches[0];
}

function cliIdForSession(deps: RecallRewindDeps, ds: DaemonSession): string | undefined {
  if (deps.getCliId) return deps.getCliId(ds);
  const snapshot = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  if (snapshot) return snapshot;
  try {
    return getBot(ds.larkAppId).config.cliId;
  } catch {
    return undefined;
  }
}

function isClaudeRewindSupported(deps: RecallRewindDeps, ds: DaemonSession): boolean {
  if (cliIdForSession(deps, ds) !== 'claude-code') return false;
  return !isRemoteBackendSession(ds) && !isSharedAdoptSession(ds) && !ds.adoptedFrom;
}

function isSessionBusy(ds: DaemonSession): boolean {
  if (isSessionTransferring(ds) || hasProtectedSessionMutationOwnership(ds)) return true;
  const screen = ds.lastScreenStatus;
  return !!ds.worker && !ds.worker.killed && screen !== 'idle' && screen !== 'limited';
}

async function notify(
  deps: RecallRewindDeps,
  ds: DaemonSession,
  key: string,
  params?: Record<string, string | number>,
): Promise<void> {
  try {
    await deps.sendNotice(ds, t(key, params, localeForBot(ds.larkAppId)));
  } catch (err) {
    logger.warn(`[recall-rewind] notice ${key} failed for ${ds.session.sessionId.substring(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function notifyRecallConfirmation(
  deps: RecallRewindDeps,
  ds: DaemonSession,
  input: {
    target: RewindCheckpoint;
    turnId: string;
    senderOpenId: string;
    mergedOtherCount: number;
  },
): Promise<void> {
  const locale = localeForBot(ds.larkAppId);
  const { target, turnId, senderOpenId, mergedOtherCount } = input;
  // Recall cards deliberately carry no recalled text: only the turn range and
  // byte count, and no preview in the button value.
  const card = buildRewindConfirmCard({
    rootId: sessionAnchorId(ds),
    sessionId: ds.session.sessionId,
    kind: 'recall',
    index: target.index,
    turns: target.index,
    bytes: target.removedBytes,
    invokerOpenId: senderOpenId,
    turnId,
    targetUuid: target.uuid,
    targetOffset: target.offset,
    ...(mergedOtherCount > 0 ? { mergedOthers: mergedOtherCount } : {}),
    phase: 'pending',
  }, locale);
  try {
    await deps.sendRewindConfirmCard(ds, card);
  } catch (err) {
    logger.warn(`[recall-rewind] confirm card failed for ${ds.session.sessionId.substring(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    if (mergedOtherCount > 0 && target.index === 1) {
      await notify(deps, ds, 'cmd.recall_rewind.merged_confirm', {
        others: mergedOtherCount,
        index: target.index,
      });
    } else if (mergedOtherCount > 0) {
      await notify(deps, ds, 'cmd.recall_rewind.merged_earlier_confirm', {
        others: mergedOtherCount,
        later: target.index - 1,
        turns: target.index,
        index: target.index,
      });
    } else {
      await notify(deps, ds, 'cmd.recall_rewind.earlier_turns', {
        later: target.index - 1,
        turns: target.index,
        index: target.index,
      });
    }
  }
}

export async function handleRecalledMessageForRewind(
  input: RecallRewindInput,
  deps: RecallRewindDeps,
): Promise<RecallRewindResult> {
  if (input.recallType && input.recallType !== 'message_owner') {
    logger.info(`[recall-rewind] ignored recalled message ${input.messageId.substring(0, 12)}: recallType=${input.recallType}`);
    return { action: 'ignored' };
  }
  if (!deps.isRecallActionEnabled()) {
    logger.info(`[recall-rewind] recall-triggered session actions disabled; ignoring recalled message ${input.messageId.substring(0, 12)}`);
    return { action: 'ignored' };
  }
  const match = findRecallTurn(deps, input);
  if (!match) {
    logger.info(`[recall-rewind] no active session turn for recalled message ${input.messageId.substring(0, 12)} in chat ${input.chatId.substring(0, 12)}`);
    return { action: 'ignored' };
  }
  const { ds, turnId, senderOpenId } = match;
  if (!deps.canOperate(input.larkAppId, input.chatId, senderOpenId)) {
    logger.info(`[recall-rewind] ignored turn ${turnId.substring(0, 12)} in session ${ds.session.sessionId.substring(0, 8)}: sender is not an operator`);
    return { action: 'ignored' };
  }

  // 1. 尚未送到 CLI 的排队轮次：所有 CLI 都可以取消。合并轮次包含未撤回
  // 消息时不能整轮静默删除，只提示不自动取消。
  let submittedButUnanchored = false;
  if (!match.anchorEntryId && (!match.current || sessionHasQueuedTurn(ds, turnId))) {
    if (match.mergedOtherCount > 0) {
      await notify(deps, ds, 'cmd.recall_rewind.merged_queued', { others: match.mergedOtherCount });
      return {
        action: 'notified_merged_queued',
        sessionId: ds.session.sessionId,
        turnId,
        mergedOthers: match.mergedOtherCount,
      };
    }
    let status: QueuedWorkerTurnCancelStatus;
    try {
      status = await deps.cancelQueuedTurn(ds, turnId);
    } catch (err) {
      logger.warn(`[recall-rewind] queued cancel failed for turn ${turnId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
      status = 'delivery_failed';
    }
    if (status === 'merged_turn') {
      await notify(deps, ds, 'cmd.recall_rewind.merged_queued_unknown');
      return { action: 'notified_merged_queued', sessionId: ds.session.sessionId, turnId };
    }
    if (status === 'queued_removed') {
      // The worker queue is only one owner: a promoted activation journal or
      // durable tail can still hold this turn and replay it on recovery. Run
      // the daemon-side tombstone/cleanup + successor release too.
      let cleaned = false;
      try {
        cleaned = await deps.cancelDaemonQueuedTurn(ds, turnId);
      } catch (err) {
        logger.warn(`[recall-rewind] daemon durable cleanup after worker removal failed for turn ${turnId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!cleaned && ds.activationCancellationPending === true) {
        // The worker copy is gone, but the daemon durable tombstone/cleanup
        // write failed. Do not report success while restart could replay it.
        deps.retryQueuedCancel?.(ds, turnId);
        await notify(deps, ds, 'cmd.recall_rewind.queued_cancel_pending');
        logger.warn(`[recall-rewind] worker removed queued turn ${turnId.substring(0, 12)} but daemon cancellation is pending durable persistence`);
        return { action: 'notified_cancel_failed', sessionId: ds.session.sessionId, turnId, reason: 'persistence_pending' };
      }
      logger.info(`[recall-rewind] cancelled queued turn ${turnId.substring(0, 12)} in session ${ds.session.sessionId.substring(0, 8)}`);
      return { action: 'queued_cancelled', sessionId: ds.session.sessionId, turnId };
    }
    if (status === 'timeout' || status === 'delivery_failed') {
      // Cancellation outcome is unknown: the worker may still hold the turn.
      // Do not fall through to the no-anchor "ignored" path — clean up any
      // daemon-owned copy, tell the user, and schedule a bounded retry.
      let daemonCleaned = false;
      try {
        daemonCleaned = await deps.cancelDaemonQueuedTurn(ds, turnId);
      } catch (err) {
        logger.warn(`[recall-rewind] daemon cleanup after ${status} for turn ${turnId.substring(0, 12)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      deps.retryQueuedCancel?.(ds, turnId);
      await notify(deps, ds, 'cmd.recall_rewind.queued_cancel_failed');
      logger.warn(`[recall-rewind] queued cancel for turn ${turnId.substring(0, 12)} returned ${status}${daemonCleaned ? '; daemon cleanup applied' : ''}; retry scheduled`);
      return { action: 'notified_cancel_failed', sessionId: ds.session.sessionId, turnId, reason: status };
    }
    if (status === 'restart_required') submittedButUnanchored = true;
    if (status === 'no_worker' || status === 'not_found') {
      let cancelled = false;
      try {
        cancelled = await deps.cancelDaemonQueuedTurn(ds, turnId);
      } catch (err) {
        logger.warn(`[recall-rewind] daemon queued cancel failed for turn ${turnId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (cancelled) {
        logger.info(`[recall-rewind] cancelled daemon-queued turn ${turnId.substring(0, 12)} in session ${ds.session.sessionId.substring(0, 8)}`);
        return { action: 'queued_cancelled', sessionId: ds.session.sessionId, turnId };
      }
      if (ds.activationCancellationPending === true) {
        // The daemon-side cancellation is fail-closed in memory but its
        // durable write failed; surface the failure instead of falling
        // through to an "ignored" result and retry persistence.
        deps.retryQueuedCancel?.(ds, turnId);
        await notify(deps, ds, 'cmd.recall_rewind.queued_cancel_pending');
        logger.warn(`[recall-rewind] daemon cancellation for turn ${turnId.substring(0, 12)} is pending durable persistence`);
        return { action: 'notified_cancel_failed', sessionId: ds.session.sessionId, turnId, reason: 'persistence_pending' };
      }
    }
  }

  if (!isClaudeRewindSupported(deps, ds)) return { action: 'ignored' };

  if (!match.anchorEntryId) {
    if (match.current || submittedButUnanchored || isSessionBusy(ds)) {
      await notify(deps, ds, 'cmd.recall_rewind.busy');
      return { action: 'notified_busy', sessionId: ds.session.sessionId, turnId };
    }
    logger.info(`[recall-rewind] turn ${turnId.substring(0, 12)} in session ${ds.session.sessionId.substring(0, 8)} has no native transcript anchor; ignored`);
    return { action: 'ignored' };
  }

  if (isSessionBusy(ds)) {
    await notify(deps, ds, 'cmd.recall_rewind.busy');
    return { action: 'notified_busy', sessionId: ds.session.sessionId, turnId };
  }

  const transcript = resolveClaudeRewindTranscript(ds, deps.dataDir);
  if (!transcript) return { action: 'ignored' };

  let checkpoints: RewindCheckpoint[];
  try {
    checkpoints = scanClaudeTranscriptCheckpoints(transcript.jsonl, RECALL_REWIND_SCAN_LIMIT, transcript.scope);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.warn(`[recall-rewind] transcript scan failed for session ${ds.session.sessionId.substring(0, 8)}: ${error}`);
    await notify(deps, ds, 'cmd.recall_rewind.failed', { error });
    return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'failed' };
  }
  const target = checkpoints.find(checkpoint => checkpoint.uuid === match.anchorEntryId);
  // Not found means the transcript was already cut/rotated or the turn is
  // older than the scan window; stay silent so duplicate recall deliveries
  // cannot spam the thread.
  if (!target) {
    logger.info(`[recall-rewind] no transcript checkpoint for recalled turn ${turnId.substring(0, 12)} in session ${ds.session.sessionId.substring(0, 8)} (already rewound or outside scan window)`);
    return { action: 'ignored' };
  }

  if (target.beforeCompaction) {
    await notify(deps, ds, 'cmd.recall_rewind.before_compaction');
    return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'compaction' };
  }
  if (!target.resumable) {
    await notify(deps, ds, 'cmd.recall_rewind.first_turn');
    return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'first_turn' };
  }
  if (target.index > REWIND_CHECKPOINT_LIMIT) {
    await notify(deps, ds, 'cmd.recall_rewind.too_old', { later: target.index - 1, limit: REWIND_CHECKPOINT_LIMIT });
    return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'too_old' };
  }
  if (target.index > 1) {
    await notifyRecallConfirmation(deps, ds, {
      target,
      turnId,
      senderOpenId,
      mergedOtherCount: match.mergedOtherCount,
    });
    return { action: 'notified_earlier', sessionId: ds.session.sessionId, turnId, index: target.index };
  }
  if (match.mergedOtherCount > 0) {
    // The recalled message shares its final turn with messages that were not
    // recalled; deleting the merged turn requires explicit confirmation even
    // when it is the latest turn.
    await notifyRecallConfirmation(deps, ds, {
      target,
      turnId,
      senderOpenId,
      mergedOtherCount: match.mergedOtherCount,
    });
    return {
      action: 'notified_merged',
      sessionId: ds.session.sessionId,
      turnId,
      index: target.index,
      mergedOthers: match.mergedOtherCount,
    };
  }

  const execute = deps.executeRewind ?? executeClaudeRewind;
  let outcome: Awaited<ReturnType<typeof executeClaudeRewind>>;
  try {
    outcome = await execute({
      activeSessions: deps.activeSessions,
      sessionId: ds.session.sessionId,
      expected: { index: 1, target },
      transcript,
      dataDir: deps.dataDir,
      logTag: ds.session.sessionId.substring(0, 8),
    });
  } catch (err) {
    outcome = { ok: false, code: 'error', error: err instanceof Error ? err.message : String(err) };
  }
  if (!outcome.ok) {
    if (outcome.code === 'gone') return { action: 'ignored' };
    if (outcome.code === 'busy') {
      await notify(deps, ds, 'cmd.recall_rewind.busy');
      return { action: 'notified_busy', sessionId: ds.session.sessionId, turnId };
    }
    if (outcome.code === 'moved') {
      await notify(deps, ds, 'cmd.recall_rewind.moved');
      return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'moved' };
    }
    await notify(deps, ds, 'cmd.recall_rewind.failed', { error: outcome.error ?? 'unknown' });
    return { action: 'notified_blocked', sessionId: ds.session.sessionId, turnId, reason: 'failed' };
  }

  const result = outcome.result;
  logger.info(`[recall-rewind] rolled back turn ${turnId.substring(0, 12)} for session ${ds.session.sessionId.substring(0, 8)}, removed ${result.removedBytes} bytes, backup ${result.backupPath}`);
  const backupRetention = {
    days: Math.round(REWIND_BACKUP_RETENTION.maxAgeMs / 86_400_000),
    keep: REWIND_BACKUP_RETENTION.maxPerTranscript,
  };
  await notify(
    deps,
    ds,
    outcome.cleanupError ? 'cmd.recall_rewind.done_cleanup_warn' : 'cmd.recall_rewind.done',
    {
      turns: 1,
      bytes: result.removedBytes,
      backup: result.backupPath,
      ...backupRetention,
      ...(outcome.cleanupError ? { error: outcome.cleanupError } : {}),
    },
  );
  void pruneRewindBackupsBeside(result.backupPath, {
    dataDir: deps.dataDir,
    log: note => logger.info(`[recall-rewind] ${note}`),
  });
  return { action: 'rewound', sessionId: ds.session.sessionId, turnId, removedBytes: result.removedBytes, backupPath: result.backupPath };
}
