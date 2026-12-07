// src/core/turn-outcome.ts
//
// 在轮次终态处记下「本轮结果」（Session.lastTurn），供会话任务状态推导使用。
// 已交付只认两样确定事实同时成立：轮次正常结束 + 本轮有最终回复的送达回执；
// 其余一律不标已交付。
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { SUPPORTED_LOCALES, t } from '../i18n/index.js';
import * as sessionStore from '../services/session-store.js';
import { shouldNotifyTurnFailure } from '../services/turn-failure-notice.js';
import { NO_TRANSCRIPT_START_ERROR_CODE, preStartDiagnosticDetail } from '../services/pre-start-diagnostic.js';
import type { BridgeSendMarker } from '../services/bridge-fallback-gate.js';
export { NO_TRANSCRIPT_START_ERROR_CODE } from '../services/pre-start-diagnostic.js';
import { logger } from '../utils/logger.js';
import { dashboardEventBus } from './dashboard-events.js';
import { waitForTurnFinalOutputDeliveryDrain } from './final-output-delivery-drain.js';
import { waitAllWithin } from './producer-quiescence.js';
import {
  lastTurnCurrentThrough,
  normalizeLastTurn,
  replySummaryLine,
  TASK_BLOCKED_ERROR_CODE,
  type SessionLastTurn,
  type TurnOutcome,
} from './session-task-status.js';
import { emitSessionTaskEvent } from './session-task-events.js';
import { sameMergedTurnGroup } from './turn-absorption-state.js';
import type { DaemonSession } from './types.js';

/** 等本轮 daemon 兜底最终回复投递完成的上限，覆盖现有 0/5/15 秒重试序列。 */
export const TURN_OUTCOME_DRAIN_TIMEOUT_MS = 30_000;
const FINAL_TEXT_MEMORY = 16;
const MARKER_TAIL_BYTES = 64 * 1024;

/** daemon 自己发起的维护轮（阈值 / 空闲自动压缩），不是任何人的任务。 */
export function isMaintenanceTurnId(turnId: string): boolean {
  return turnId.startsWith('auto-compact:');
}

export interface TurnOutcomeTerminal {
  turnId: string;
  dispatchAttempt?: number;
  status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
  errorCode?: string;
}

export function classifyTurnOutcome(
  terminal: TurnOutcomeTerminal,
  facts: { recoveryHandled: boolean; finalDelivered: boolean },
): TurnOutcome {
  if (terminal.status === 'completed') return facts.finalDelivered ? 'delivered' : 'no_output';
  // 自动续跑接管的失败还没有结论；续跑失败时 daemon 会举手，那条信号会把会话归到「需要你」。
  if (facts.recoveryHandled) return 'no_output';
  return shouldNotifyTurnFailure({
    status: terminal.status,
    ...(terminal.errorCode !== undefined ? { errorCode: terminal.errorCode } : {}),
  }) ? 'interrupted' : 'no_output';
}

const finalTexts = new WeakMap<DaemonSession, Map<string, string>>();
// Full delivered context for Codex next-step generation. Keep the same 16-turn
// bound as the summary cache and cap each body; do not add another disk copy.
const finalFullTexts = new WeakMap<DaemonSession, Map<string, string>>();
const FINAL_REPLY_CONTEXT_MAX_CHARS = 2_000;
const finalKinds = new WeakMap<DaemonSession, Map<string, 'answer' | 'diagnostic' | 'blocked'>>();
const terminalStatuses = new WeakMap<DaemonSession, Map<string, TurnOutcomeTerminal>>();

export function hasCompletedTurn(ds: DaemonSession, turnId: string, dispatchAttempt?: number): boolean {
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  return terminal?.status === 'completed' && terminal.dispatchAttempt === dispatchAttempt;
}
const turnStarts = new WeakMap<DaemonSession, Map<string, number>>();
const turnDispatches = new WeakMap<DaemonSession, Map<string, number>>();
const excludedActivityAt = new WeakMap<DaemonSession, Map<string, number>>();
const outcomeSeq = new WeakMap<DaemonSession, number>();
/** 没写盘的「无最终输出」：它的最终回复晚到时仍可补登成已交付。 */
const heldBackNoOutput = new WeakMap<DaemonSession, { turnId: string; at: number }>();

function remember<V>(store: WeakMap<DaemonSession, Map<string, V>>, ds: DaemonSession, turnId: string, value: V): void {
  const map = store.get(ds) ?? new Map<string, V>();
  store.set(ds, map);
  map.delete(turnId);
  map.set(turnId, value);
  while (map.size > FINAL_TEXT_MEMORY) map.delete(map.keys().next().value!);
}

function noteAnswered(ds: DaemonSession, turnId: string): void {
  if (turnId && !isTurnBlocked(ds, turnId)) remember(finalKinds, ds, turnId, 'answer');
}

type TurnDeliveryBlocks = NonNullable<DaemonSession['session']['turnDeliveryBlocks']>;

/** 本轮报过的阻碍还没被本轮的结果回执解除。阻碍记录没写进盘时，内存里的 'blocked' 仍然算数。 */
export function isTurnBlocked(ds: DaemonSession, turnId: string): boolean {
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (block) return !block.resolvedBy;
  return finalKinds.get(ds)?.get(turnId) === 'blocked'
    || (ds.session.lastTurn?.turnId === turnId && ds.session.lastTurn.errorCode === TASK_BLOCKED_ERROR_CODE);
}

function withTurnDeliveryBlock(
  blocks: TurnDeliveryBlocks | undefined,
  turnId: string,
  block: TurnDeliveryBlocks[string],
): TurnDeliveryBlocks {
  const { [turnId]: _previous, ...rest } = blocks ?? {};
  return Object.fromEntries([...Object.entries(rest), [turnId, block]].slice(-FINAL_TEXT_MEMORY));
}

/** 只改了阻碍记录时单独写盘；写不进去就退回原来的记录。 */
function saveTurnDeliveryBlocks(ds: DaemonSession, previous: TurnDeliveryBlocks | undefined): boolean {
  const sessionId = ds.session.sessionId;
  try {
    if (sessionStore.getSession(sessionId)?.status !== 'active') throw new Error('session is not active');
    sessionStore.updateSession(ds.session);
    return true;
  } catch (err) {
    ds.session.turnDeliveryBlocks = previous;
    logger.warn(`[${sessionId.slice(0, 8)}] task blocker save failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * `botmux send --attention` 报了本轮的阻碍：这一轮不算交付，daemon 重启后也一样。已经记成
 * 已交付的同一轮改成「无最终输出 / task_blocked」。重放同一条消息、或早于已记录阻碍 / 已解除
 * 时刻的旧报告不改任何东西，返回 false。写盘失败时阻碍仍留在内存里，轮次终态再从发送标记补记。
 */
export function noteTurnBlocked(ds: DaemonSession, turnId: string, messageId?: string, at: number = Date.now()): boolean {
  if (!turnId || isTurnOutcomeExcluded(ds, turnId) || ds.session.status !== 'active') return false;
  const previous = ds.session.turnDeliveryBlocks;
  const old = previous?.[turnId];
  // 同一条消息重放，或同一次发送的附件消息（和主消息共用发送时刻），都算同一次报告。
  if (old && (old.at === at || (old.messageId !== undefined && old.messageId === messageId))) return !old.resolvedBy;
  if (old && (at < old.at || (old.resolvedAt !== undefined && at <= old.resolvedAt))) return false;
  remember(finalKinds, ds, turnId, 'blocked');
  const current = normalizeLastTurn(ds.session.lastTurn);
  const terminalStatus = terminalStatuses.get(ds)?.get(turnId)?.status ?? old?.terminalStatus
    ?? (current?.turnId === turnId && current.outcome === 'delivered' ? 'completed' : undefined);
  ds.session.turnDeliveryBlocks = withTurnDeliveryBlock(previous, turnId, {
    at,
    ...(messageId ? { messageId } : {}),
    ...(terminalStatus ? { terminalStatus } : {}),
  });
  let saved: boolean;
  if (current?.turnId === turnId && current.outcome !== 'interrupted'
    && current.errorCode !== TASK_BLOCKED_ERROR_CODE && resultStillCurrent(ds, current)) {
    const { summary: _summary, ...rest } = current;
    saved = commitLastTurn(ds, { ...rest, outcome: 'no_output', errorCode: TASK_BLOCKED_ERROR_CODE });
  } else {
    saved = saveTurnDeliveryBlocks(ds, previous);
  }
  if (!saved) ds.session.turnDeliveryBlocks = previous;
  return true;
}

/**
 * 发送标记或 worker 报来的显式回复回执。阻碍回执记成阻碍；只有本轮之后另发的一条标成任务结果的
 * auxiliary 消息才解除阻碍，轮次已正常结束时把「无最终输出」补成已交付。
 */
export function noteExplicitTaskReceipt(ds: DaemonSession, receipt: {
  turnId: string;
  messageId?: string;
  responseKind?: string;
  taskDelivery?: BridgeSendMarker['taskDelivery'];
  sentAtMs?: number;
  previewText?: string;
}): void {
  const { turnId, messageId, sentAtMs } = receipt;
  if (!turnId || !messageId || typeof sentAtMs !== 'number' || !Number.isFinite(sentAtMs)) return;
  if (receipt.taskDelivery === 'blocked') {
    noteTurnBlocked(ds, turnId, messageId, sentAtMs);
    return;
  }
  const previous = ds.session.turnDeliveryBlocks;
  const block = previous?.[turnId];
  if (receipt.taskDelivery !== 'result' || receipt.responseKind !== 'auxiliary'
    || !block?.messageId || block.resolvedBy || block.messageId === messageId || sentAtMs <= block.at
    || ds.session.status !== 'active' || isTurnOutcomeExcluded(ds, turnId)) return;
  const summary = replySummaryLine(receipt.previewText);
  ds.session.turnDeliveryBlocks = {
    ...previous,
    [turnId]: { ...block, resolvedBy: messageId, resolvedAt: sentAtMs, ...(summary ? { resultSummary: summary } : {}) },
  };
  const current = normalizeLastTurn(ds.session.lastTurn);
  const completed = (terminalStatuses.get(ds)?.get(turnId)?.status ?? block.terminalStatus) === 'completed';
  let saved: boolean;
  if (completed && current?.turnId === turnId && current.outcome === 'no_output' && resultStillCurrent(ds, current)) {
    const { errorCode: _errorCode, summary: _summary, ...rest } = current;
    saved = commitLastTurn(ds, {
      ...rest, outcome: 'delivered', at: Math.max(current.at, sentAtMs), ...(summary ? { summary } : {}),
    });
  } else {
    saved = saveTurnDeliveryBlocks(ds, previous);
  }
  if (!saved) {
    ds.session.turnDeliveryBlocks = previous;
    return;
  }
  remember(finalKinds, ds, turnId, 'answer');
}

let inputOrder = 0;
const latestInput = new WeakMap<DaemonSession, { turnId: string; order: number; displacedTurnId?: string }>();
const admittedInputs = new WeakMap<DaemonSession, Map<string, number>>();

/** Reserve at entry; only an input that passes routing/admission can publish it. */
export function nextTurnInputOrder(): number {
  return ++inputOrder;
}

export function noteTurnInputActivity(ds: DaemonSession, turnId: string, order = nextTurnInputOrder()): void {
  const admitted = admittedInputs.get(ds)?.get(turnId);
  const latest = latestInput.get(ds);
  if (!turnId || admitted !== undefined || latest?.turnId === turnId) return;
  remember(admittedInputs, ds, turnId, order);
  if (latest && latest.order > order) return;
  latestInput.set(ds, { turnId, order, displacedTurnId: ds.currentTurnId });
}

/** daemon 开始一轮（把输入交给 CLI）时调用。 */
export function noteTurnStarted(ds: DaemonSession, turnId: string, at: number = Date.now()): void {
  if (turnId) remember(turnStarts, ds, turnId, at);
}

/** 这一轮开始的时刻；daemon 重启前开始的、或已被挤出记录窗口的轮没有。 */
export function turnStartedAt(ds: DaemonSession, turnId: string): number | undefined {
  return turnStarts.get(ds)?.get(turnId);
}

/** 实际把这一轮交给 worker / fork 管线的时刻；不含此前的身份准备与持久化等待。 */
export function noteTurnDispatched(ds: DaemonSession, turnId: string, at: number = Date.now()): void {
  if (turnId) remember(turnDispatches, ds, turnId, at);
}

/** 实际转交时刻，只用于覆盖转交后、worker ACK 前的短窗口。 */
export function turnDispatchedAt(ds: DaemonSession, turnId: string): number | undefined {
  return turnDispatches.get(ds)?.get(turnId);
}

let restoredNotices: string[] | undefined;

/** 重启后从终端记录恢复的回复前面带一行提示，摘要要的是提示后面的正文。 */
function stripRestoredNotice(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  restoredNotices ??= SUPPORTED_LOCALES.map(locale => t('worker.bridge_restored_turn_notice', undefined, locale));
  const text = raw.trimStart();
  const notice = restoredNotices.find(n => text.startsWith(n));
  return notice ? text.slice(notice.length) : raw;
}

function boundedFinalText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  return text.length > FINAL_REPLY_CONTEXT_MAX_CHARS
    ? `${text.slice(0, FINAL_REPLY_CONTEXT_MAX_CHARS - 1)}…`
    : text;
}

/** daemon 投递最终回复时记下首行摘要和有界正文，供卡片与下一步建议使用。 */
export function noteFinalReplyText(ds: DaemonSession, turnId: string, raw: unknown): void {
  if (!turnId) return;
  noteAnswered(ds, turnId);
  const text = stripRestoredNotice(raw);
  const line = replySummaryLine(text);
  if (!line) return;
  remember(finalTexts, ds, turnId, line);
  const fullText = boundedFinalText(text);
  if (fullText) remember(finalFullTexts, ds, turnId, fullText);
}

/** 投递出去的是「没匹配到最终文本」诊断，不是模型的答复：不算本轮的最终回复。 */
export function noteDiagnosticFinal(ds: DaemonSession, turnId: string): void {
  if (!turnId || isTurnBlocked(ds, turnId) || finalKinds.get(ds)?.get(turnId) === 'answer') return;
  remember(finalKinds, ds, turnId, 'diagnostic');
}

/**
 * 最终输出通道送达了一条消息。失败卡不是最终回复；「已完成但没匹配到最终文本」的诊断只记成诊断；
 * 其余记下正文第一行，回执晚于本轮结果落盘的补成已交付。
 */
export function noteFinalOutputReceipt(
  ds: DaemonSession,
  turnId: string,
  receipt: { turnFailed?: boolean; emptyCompletedNotice?: boolean; text: unknown },
  opts: { now?: () => number; dataDir?: string; exactAttempt?: { dispatchAttempt?: number } } = {},
): void {
  if (receipt.turnFailed) return;
  if (receipt.emptyCompletedNotice) {
    noteDiagnosticFinal(ds, turnId);
    return;
  }
  noteFinalReplyText(ds, turnId, receipt.text);
  noteLateFinalReply(ds, turnId, opts);
}

/** 自动压缩和 HTTP 调用方的轮不进群，不能顶掉会话上用户看得到的本轮结果。 */
export function isTurnOutcomeExcluded(ds: DaemonSession, turnId: string): boolean {
  return isMaintenanceTurnId(turnId)
    || ds.session.idleAutoCompact?.inFlight?.turnId === turnId
    || ds.idleAutoCompactDispatchedTurnId === turnId
    || !!ds.pendingWaitPromises?.has(turnId)
    || !!ds.asyncTriggerResults?.has(turnId)
    || !!ds.settledHttpTerminalTurns?.has(turnId);
}

function resultStillCurrent(ds: DaemonSession, turn: SessionLastTurn | undefined): turn is SessionLastTurn {
  return !!turn && !(ds.lastMessageAt > lastTurnCurrentThrough(turn));
}

/** turn-sends 尾部的发送标记，按写入顺序。 */
function readSendMarkerTail(dataDir: string, sessionId: string): BridgeSendMarker[] {
  const path = join(dataDir, 'turn-sends', `${sessionId}.jsonl`);
  if (!existsSync(path)) return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, MARKER_TAIL_BYTES);
    if (length <= 0) return [];
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.subarray(0, read).toString('utf8').split('\n');
    if (size > length) lines.shift();
    const rows: BridgeSendMarker[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object') rows.push(row);
      } catch { /* 并发写入的半行 */ }
    }
    return rows;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/** `botmux send --response-kind final` 的正文预览在 turn-sends 里，按 turnId 从尾部反查。 */
function readFinalSendText(dataDir: string, sessionId: string, turnId: string): string | undefined {
  const rows = readSendMarkerTail(dataDir, sessionId);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.turnId === turnId && row.responseKind === 'final' && typeof row.previewText === 'string') {
      return row.previewText;
    }
  }
  return undefined;
}

export function readFinalSendPreview(dataDir: string, sessionId: string, turnId: string): string | undefined {
  return replySummaryLine(readFinalSendText(dataDir, sessionId, turnId));
}

/** Bounded multiline reply used only as generation context, not as the dashboard summary. */
export function turnFinalText(ds: DaemonSession, turnId: string, dataDir: string): string | undefined {
  return finalFullTexts.get(ds)?.get(turnId) ?? boundedFinalText(readFinalSendText(dataDir, ds.session.sessionId, turnId));
}

export function turnFinalSummary(ds: DaemonSession, turnId: string, dataDir: string): string | undefined {
  // 解除阻碍的是另发的结果消息，摘要取它，不取报阻碍的那条。
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (block?.resolvedBy) return block.resultSummary;
  return finalTexts.get(ds)?.get(turnId) ?? readFinalSendPreview(dataDir, ds.session.sessionId, turnId);
}

function commitLastTurn(ds: DaemonSession, lastTurn: SessionLastTurn): boolean {
  const sessionId = ds.session.sessionId;
  // 等待期间会话可能已经关闭：用整行写回会把已关闭的行改回 active。
  let stored;
  try { stored = sessionStore.getSession(sessionId); } catch { return false; }
  if (ds.session.status !== 'active' || !stored || stored.status !== 'active') return false;
  const previous = ds.session.lastTurn;
  ds.session.lastTurn = lastTurn;
  try {
    sessionStore.updateSession(ds.session);
  } catch (err) {
    if (ds.session.lastTurn === lastTurn) ds.session.lastTurn = previous;
    logger.warn(`[${sessionId.slice(0, 8)}] turn outcome save failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  dashboardEventBus.publish({ type: 'session.update', body: { sessionId, patch: { lastTurn } } });
  const unchanged = previous?.turnId === lastTurn.turnId && previous.outcome === lastTurn.outcome;
  if (lastTurn.outcome !== 'no_output' && !unchanged && ds.session.chatId) emitSessionTaskEvent({ chatId: ds.session.chatId, sessionId });
  return true;
}

/**
 * 轮次终态时调用。completed 先等本轮 daemon 兜底最终回复投递落地（它的送达回执在
 * 飞书往返之后才记，可能晚于终态），再看有没有最终回复。只有最后一个终态能写，
 * 早到的旧轮等待结束后不会盖掉新轮的结果。
 */
export async function recordTurnOutcome(
  ds: DaemonSession,
  terminal: TurnOutcomeTerminal,
  opts: {
    recoveryHandled: boolean;
    /** Per-turn facts, independent of whether this turn still owns the latest projection. */
    onClassified?: (outcome: TurnOutcome) => void;
    isFinalDelivered: () => boolean;
    /** Host turn that answered a mid-turn absorbed follow-up; drained alongside
     *  `terminal.turnId` and consulted as summary fallback when this turn has no
     *  standalone reply of its own. */
    fallbackTurnId?: string;
    drainTimeoutMs?: number;
    now?: () => number;
    dataDir?: string;
  },
): Promise<SessionLastTurn | undefined> {
  if (ds.session.vcMeetingReceiver) return undefined;
  const now = opts.now ?? Date.now;
  const seq = (outcomeSeq.get(ds) ?? 0) + 1;
  outcomeSeq.set(ds, seq);
  remember(terminalStatuses, ds, terminal.turnId, terminal);
  const fallbackTurnId = opts.fallbackTurnId && opts.fallbackTurnId !== terminal.turnId
    ? opts.fallbackTurnId
    : undefined;
  if (terminal.status === 'completed') {
    const drains = [waitForTurnFinalOutputDeliveryDrain(ds, terminal.turnId)];
    if (fallbackTurnId) drains.push(waitForTurnFinalOutputDeliveryDrain(ds, fallbackTurnId));
    await waitAllWithin(
      drains,
      now() + (opts.drainTimeoutMs ?? TURN_OUTCOME_DRAIN_TIMEOUT_MS),
      now,
    );
  }
  const dataDir = opts.dataDir ?? config.session.dataDir;
  // 发送标记比举手状态更经得住写盘失败和 daemon 重启：只按它补记阻碍和结果，不重发任何消息。
  for (const marker of readSendMarkerTail(dataDir, ds.session.sessionId)) {
    if (marker.turnId === terminal.turnId && marker.taskDelivery && marker.deliveryKind === 'current_session_send') {
      noteExplicitTaskReceipt(ds, { ...marker, turnId: terminal.turnId });
    }
  }
  const blocked = isTurnBlocked(ds, terminal.turnId);
  const resolved = !!ds.session.turnDeliveryBlocks?.[terminal.turnId]?.resolvedBy;
  const ownKind = finalKinds.get(ds)?.get(terminal.turnId);
  const effectiveKind = ownKind ?? (fallbackTurnId ? finalKinds.get(ds)?.get(fallbackTurnId) : undefined);
  const outcome = classifyTurnOutcome(terminal, {
    recoveryHandled: opts.recoveryHandled,
    finalDelivered: terminal.status === 'completed' && (resolved
      || (opts.isFinalDelivered() && !blocked && effectiveKind !== 'diagnostic')),
  });
  opts.onClassified?.(outcome);
  if (outcomeSeq.get(ds) !== seq) return undefined;
  const at = now();
  const current = normalizeLastTurn(ds.session.lastTurn);
  const startedAt = turnStarts.get(ds)?.get(terminal.turnId);
  // 没有新消息就跑完、也没产出的轮（提示缓存保活、HTTP 等待、无输出的定时任务）不是新任务，
  // 不该盖掉还代表现状的上一个结果。上一个结果落定之前就开始的轮例外：那是收尾时追发的消息，
  // 它的结果才是现状（追发时间早于上一个结果的落定时间，光比最近消息时间看不出来）。
  const followUp = startedAt !== undefined && current !== undefined && startedAt < current.at;
  // 报了阻碍的轮是要人接手的新情况，即使没有新消息也盖掉上一个结果（例如定时巡检举手）。
  if (outcome === 'no_output' && !blocked && current?.turnId !== terminal.turnId && resultStillCurrent(ds, current) && !followUp) {
    heldBackNoOutput.set(ds, { turnId: terminal.turnId, at });
    return undefined;
  }
  heldBackNoOutput.delete(ds);
  const block = ds.session.turnDeliveryBlocks?.[terminal.turnId];
  if (block) {
    // 和本轮结果一起落盘：重启后迟到的结果回执要靠它判断这一轮是否正常结束。
    ds.session.turnDeliveryBlocks = { ...ds.session.turnDeliveryBlocks, [terminal.turnId]: { ...block, terminalStatus: terminal.status } };
  }
  const summary = outcome === 'delivered'
    ? (turnFinalSummary(ds, terminal.turnId, dataDir)
      ?? (fallbackTurnId ? turnFinalSummary(ds, fallbackTurnId, dataDir) : undefined))
    : undefined;
  const lastTurn: SessionLastTurn = {
    turnId: terminal.turnId,
    outcome,
    at,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(outcome === 'interrupted' ? { errorCode: terminal.errorCode ?? terminal.status } : {}),
    ...(outcome === 'no_output' && blocked ? { errorCode: TASK_BLOCKED_ERROR_CODE } : {}),
  };
  return commitLastTurn(ds, lastTurn) ? lastTurn : undefined;
}

/**
 * 普通轮 pre-start lease 到期时，把本轮持久化成 `interrupted / no_transcript_start`。
 * 丢弃事实只在「这一轮仍确切代表会话现状」时有效， freshness / exact-turn 守卫：
 *  - 维护轮（自动压缩）、Wait/async/HTTP 等被排除的轮不进群，不能顶掉可见结果；VC 接收会话无任务板；
 *  - 必须精确命中当前 currentTurnId 与 dispatch high-water 的同一 attempt
 *    （同 turnId 的数字 attempt 重投是另一段在跑的活）；
 *  - 这一轮若已拿到自己的 terminal，交给 recordTurnOutcome 的更强结算，不覆盖；
 *  - 已有结果若与本轮同属一个 absorption 合并组（例如 host 轮已交付），或仍是代表现状的更新一轮结果，
 *    绝不降级。
 * 不持久化任何终端画面内容，只将允许名单上的类别转为固定文案。
 */
export function recordUnstartedTurnExpiry(
  ds: DaemonSession,
  claim: { turnId: string; dispatchAttempt?: number; diagnostic?: unknown; now?: () => number },
): SessionLastTurn | undefined {
  if (ds.session.vcMeetingReceiver || !claim.turnId) return undefined;
  const { turnId } = claim;
  if (isTurnOutcomeExcluded(ds, turnId)) return undefined;
  if (ds.currentTurnId !== turnId) return undefined;
  const latest = latestInput.get(ds);
  if (latest && latest.turnId !== turnId) {
    const admitted = admittedInputs.get(ds)?.get(turnId);
    if (latest.displacedTurnId === turnId || (admitted !== undefined && admitted < latest.order)) return undefined;
  }
  const currentAttempt = ds.turnDispatchAttemptHighWater?.turnId === turnId
    ? ds.turnDispatchAttemptHighWater.dispatchAttempt
    : undefined;
  if (currentAttempt !== claim.dispatchAttempt) return undefined;
  // 只有「确实存在且 attempt 精确匹配」的 terminal 才有更强结算；没有 terminal 时
  // terminal?.dispatchAttempt 也是 undefined，不能让它与普通轮的 undefined attempt 误判相等。
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  if (terminal && terminal.dispatchAttempt === claim.dispatchAttempt) return undefined;
  const current = normalizeLastTurn(ds.session.lastTurn);
  if (current) {
    if (sameMergedTurnGroup(ds, current.turnId, turnId)) return undefined;
    if (resultStillCurrent(ds, current)) return undefined;
  }
  const at = (claim.now ?? Date.now)();
  const startedAt = turnStarts.get(ds)?.get(turnId);
  const detail = preStartDiagnosticDetail(claim.diagnostic);
  const lastTurn: SessionLastTurn = {
    turnId,
    outcome: 'interrupted',
    at,
    ...(startedAt !== undefined ? { startedAt } : {}),
    errorCode: NO_TRANSCRIPT_START_ERROR_CODE,
    ...(detail ? { detail } : {}),
  };
  if (!commitLastTurn(ds, lastTurn)) return undefined;
  heldBackNoOutput.delete(ds);
  return lastTurn;
}

/**
 * 最终回复的送达回执晚于结果落盘（投递重试超过等待上限、transcript 滞后补发）时，
 * 把同一轮的「无最终输出」补成「已交付」。只认完全相同的 turnId，且那一轮是正常结束的：
 * 失败、取消的轮即使后来送达了什么，也不是交付。
 */
export function noteLateFinalReply(
  ds: DaemonSession,
  turnId: string,
  opts: { now?: () => number; dataDir?: string; exactAttempt?: { dispatchAttempt?: number } } = {},
): SessionLastTurn | undefined {
  // 报了阻碍的轮，之后送达的回复（多是阻碍说明本身）不把它补成已交付。
  if (isTurnBlocked(ds, turnId)) return undefined;
  noteAnswered(ds, turnId);
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  if (terminal?.status !== 'completed'
    || (opts.exactAttempt && terminal.dispatchAttempt !== opts.exactAttempt.dispatchAttempt)) return undefined;
  const current = ds.session.lastTurn;
  const heldBack = heldBackNoOutput.get(ds);
  // 之后又来了新消息：这一轮已经不是「本轮」，补登会把它重新顶成当前结果。
  const sameTurnNoOutput = !!current && sameMergedTurnGroup(ds, current.turnId, turnId) && current.outcome === 'no_output' && resultStillCurrent(ds, current);
  const heldBackTurn = !!heldBack && sameMergedTurnGroup(ds, heldBack.turnId, turnId) && !(ds.lastMessageAt > heldBack.at);
  if (!sameTurnNoOutput && !heldBackTurn) return undefined;
  heldBackNoOutput.delete(ds);
  const resolvedTurnId = sameTurnNoOutput ? current!.turnId : heldBack!.turnId;
  const dataDir = opts.dataDir ?? config.session.dataDir;
  const summary = turnFinalSummary(ds, resolvedTurnId, dataDir)
    ?? (resolvedTurnId !== turnId ? turnFinalSummary(ds, turnId, dataDir) : undefined);
  const startedAt = turnStarts.get(ds)?.get(resolvedTurnId) ?? turnStarts.get(ds)?.get(turnId);
  const lastTurn: SessionLastTurn = {
    turnId: resolvedTurnId,
    outcome: 'delivered',
    at: (opts.now ?? Date.now)(),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(summary ? { summary } : {}),
  };
  return commitLastTurn(ds, lastTurn) ? lastTurn : undefined;
}

/**
 * daemon 代发的维护输入（自动压缩）会刷新会话活动时间。在刷新之前调用：当前结果如果还代表
 * 现状，就把它的有效期延到这次活动，不让维护输入把「本轮已交付」顶掉。
 */
export function holdLastTurnThrough(ds: DaemonSession, at: number): SessionLastTurn | undefined {
  const current = normalizeLastTurn(ds.session.lastTurn);
  if (!resultStillCurrent(ds, current) || at <= lastTurnCurrentThrough(current)) return undefined;
  const lastTurn: SessionLastTurn = { ...current, heldThrough: at };
  return commitLastTurn(ds, lastTurn) ? lastTurn : undefined;
}

export function excludedTurnActivityAt(ds: DaemonSession, turnId: string): number | undefined {
  const asyncAt = ds.asyncTriggerResults?.get(turnId)?.createdAt;
  const waitAt = ds.pendingWaitPromises?.get(turnId)?.createdAt;
  const cachedAt = excludedActivityAt.get(ds)?.get(turnId);
  const startedAt = turnStartedAt(ds, turnId);
  const at = asyncAt ?? waitAt ?? cachedAt ?? startedAt;
  return at !== undefined && Number.isFinite(at) && at >= 0 ? at : undefined;
}

/** An excluded HTTP/async/maintenance round has ended without replacing the
 * previous visible result. Advance only to THIS turn's own activity timestamp,
 * never the session-global lastMessageAt: a newer human input may already have
 * published a later timestamp while currentTurnId still names this excluded
 * round. Async results carry their durable createdAt; HTTP wait records the
 * same fact at registration. The bounded in-memory cache preserves it across
 * terminal retries after the live wait entry is deleted; turnStartedAt covers
 * daemon-authored maintenance rounds. */
export function holdLastTurnThroughExcludedTerminal(ds: DaemonSession, turnId: string): SessionLastTurn | undefined {
  const at = excludedTurnActivityAt(ds, turnId);
  const current = normalizeLastTurn(ds.session.lastTurn);
  if (at === undefined || !Number.isFinite(at) || at < 0 || !current || at <= lastTurnCurrentThrough(current)) return undefined;
  remember(excludedActivityAt, ds, turnId, at);
  const lastTurn: SessionLastTurn = { ...current, heldThrough: at };
  return commitLastTurn(ds, lastTurn) ? lastTurn : undefined;
}
