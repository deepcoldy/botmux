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
import { absorbedHostForTurn, sameMergedTurnGroup } from './turn-absorption-state.js';
import { isSilentScheduledTurn, retireSilentNextStep } from './silent-schedule-turns.js';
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
  hasSameConversationFollowUp?: boolean;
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
    ...(terminal.hasSameConversationFollowUp !== undefined
      ? { hasSameConversationFollowUp: terminal.hasSameConversationFollowUp }
      : {}),
  }) ? 'interrupted' : 'no_output';
}

const finalTexts = new WeakMap<DaemonSession, Map<string, string>>();
// Full delivered context for Codex next-step generation. Keep the same 16-turn
// bound as the summary cache and cap each body; do not add another disk copy.
const finalFullTexts = new WeakMap<DaemonSession, Map<string, string>>();
const FINAL_REPLY_CONTEXT_MAX_CHARS = 2_000;
interface FinalKind {
  kind: 'answer' | 'diagnostic' | 'blocked';
  deliveredAt?: number;
  dispatchAttempt?: number;
}
const finalKinds = new WeakMap<DaemonSession, Map<string, FinalKind>>();
const terminalStatuses = new WeakMap<DaemonSession, Map<string, TurnOutcomeTerminal>>();

export function hasCompletedTurn(ds: DaemonSession, turnId: string, dispatchAttempt?: number): boolean {
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  return terminal?.status === 'completed' && terminal.dispatchAttempt === dispatchAttempt;
}

/** Latest recorded terminal outcome status for `turnId`, when present.
 *  When `dispatchAttempt` is specified, matches ONLY that exact attempt;
 *  when omitted, reports the latest recorded outcome for `turnId` regardless
 *  of its attempt number (preserving failed/cancelled distinctions). */
export function latestTurnOutcomeStatus(
  ds: DaemonSession,
  turnId: string,
  dispatchAttempt?: number,
): TurnOutcomeTerminal['status'] | undefined {
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  if (!terminal) return undefined;
  if (dispatchAttempt !== undefined && terminal.dispatchAttempt !== dispatchAttempt) return undefined;
  return terminal.status;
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

// Overlapping silent fires can settle out of order. Once one has notified
// the user, a later no-output terminal must not revive the old button.
function invalidateScheduledNextStep(ds: DaemonSession, turnId?: string): boolean {
  const held = ds.session.silentScheduleNextStep;
  if (!held || turnId === held.replyTurnId) return false;
  if (turnId !== undefined && turnId !== held.scheduledTurnId && !isSilentScheduledTurn(ds, turnId)) return false;
  retireSilentNextStep(ds.session);
  return true;
}

// Checking for a still-active row can itself fail before updateSession runs.
function getSessionForTurnWrite(ds: DaemonSession) {
  try { return sessionStore.getSession(ds.session.sessionId); }
  catch (error) {
    sessionStore.saveNextStepRevocations(ds.session);
    throw error;
  }
}

/** A final receipt or human takeover can precede terminal settlement indefinitely. */
export function revokeScheduledNextStep(ds: DaemonSession, turnId?: string, directReplyId?: string): void {
  const revoked = directReplyId ? retireSilentNextStep(ds.session, directReplyId) : invalidateScheduledNextStep(ds, turnId);
  if (!revoked) return;
  const { sessionId, status } = ds.session;
  try {
    if (status === 'active' && getSessionForTurnWrite(ds)?.status === 'active') {
      sessionStore.updateSession(ds.session);
    }
  } catch (error) {
    logger.warn(`[${sessionId.slice(0, 8)}] next step revocation save failed: ${String(error)}`);
  }
}

function noteAnswered(ds: DaemonSession, turnId: string): void {
  revokeScheduledNextStep(ds, turnId);
  if (turnId && !isTurnBlocked(ds, turnId)) remember(finalKinds, ds, turnId, { kind: 'answer' });
}

type TurnDeliveryBlocks = NonNullable<DaemonSession['session']['turnDeliveryBlocks']>;
type TurnDeliveryBlock = TurnDeliveryBlocks[string];

function attemptsMatch(left: number | undefined, right: number | undefined): boolean {
  // Missing attempts are legacy evidence and remain compatible with either side.
  return left === undefined || right === undefined || left === right;
}

function taskResultResolved(block: TurnDeliveryBlock | undefined): boolean {
  return !!block?.resolvedBy && block.resolvedByHuman !== true;
}

/** 本轮报过的阻碍还没被本轮的结果回执解除。阻碍记录没写进盘时，内存里的 'blocked' 仍然算数。 */
export function isTurnBlocked(ds: DaemonSession, turnId: string, dispatchAttempt?: number): boolean {
  const memory = finalKinds.get(ds)?.get(turnId);
  if (memory?.kind === 'blocked' && attemptsMatch(memory.dispatchAttempt, dispatchAttempt)) return true;
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (block) return attemptsMatch(block.dispatchAttempt, dispatchAttempt) && !block.resolvedBy;
  const lastTurn = ds.session.lastTurn;
  if (lastTurn?.turnId !== turnId || lastTurn.errorCode !== TASK_BLOCKED_ERROR_CODE) return false;
  if (dispatchAttempt === undefined) return true;
  if (lastTurn.dispatchAttempt !== undefined) return attemptsMatch(lastTurn.dispatchAttempt, dispatchAttempt);
  // A numeric retry must not inherit an unversioned legacy result forever;
  // first-attempt compatibility remains conservative.
  return dispatchAttempt === 1;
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
    if (getSessionForTurnWrite(ds)?.status !== 'active') throw new Error('session is not active');
    sessionStore.updateSession(ds.session);
    dashboardEventBus.publish({
      type: 'session.update',
      body: {
        sessionId,
        patch: { turnDeliveryBlocks: ds.session.turnDeliveryBlocks },
      },
    });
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
export function noteTurnBlocked(
  ds: DaemonSession,
  turnId: string,
  messageId?: string,
  at: number = Date.now(),
  opts: { dispatchAttempt?: number; reason?: string } = {},
): boolean {
  if (!turnId || isTurnOutcomeExcluded(ds, turnId) || ds.session.status !== 'active') return false;
  const highWater = ds.turnDispatchAttemptHighWater;
  if (highWater?.turnId === turnId && opts.dispatchAttempt !== undefined
    && highWater.dispatchAttempt > opts.dispatchAttempt) return false;
  const previous = ds.session.turnDeliveryBlocks;
  const old = previous?.[turnId];
  const differentAttempt = !!old && old.dispatchAttempt !== undefined && opts.dispatchAttempt !== undefined
    && old.dispatchAttempt !== opts.dispatchAttempt;
  // An older retry can never replace the newer attempt's delivery state.
  if (differentAttempt && opts.dispatchAttempt! < old!.dispatchAttempt!) return false;
  // Same-attempt replay, or attachment messages sharing the primary send time.
  if (!differentAttempt && old && (old.at === at || (old.messageId !== undefined && old.messageId === messageId))) {
    return !old.resolvedBy;
  }
  if (!differentAttempt && old && (at < old.at || (old.resolvedAt !== undefined && at <= old.resolvedAt))) return false;
  const current = normalizeLastTurn(ds.session.lastTurn);
  if (current?.turnId === turnId && current.dispatchAttempt !== undefined && opts.dispatchAttempt !== undefined
    && current.dispatchAttempt > opts.dispatchAttempt) return false;
  remember(finalKinds, ds, turnId, {
    kind: 'blocked',
    ...(opts.dispatchAttempt !== undefined ? { dispatchAttempt: opts.dispatchAttempt } : {}),
  });
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  const terminalStatus = (terminal && attemptsMatch(terminal.dispatchAttempt, opts.dispatchAttempt) ? terminal.status : undefined)
    ?? (!differentAttempt ? old?.terminalStatus : undefined)
    ?? (current?.turnId === turnId && attemptsMatch(current.dispatchAttempt, opts.dispatchAttempt)
      && current.outcome === 'delivered' ? 'completed' : undefined);
  const reason = opts.reason?.replace(/\s+/g, ' ').trim().slice(0, 500);
  const block: TurnDeliveryBlock = {
    at,
    ...(messageId ? { messageId } : {}),
    ...(opts.dispatchAttempt !== undefined ? { dispatchAttempt: opts.dispatchAttempt } : {}),
    ...(reason ? { reason } : {}),
    ...(terminalStatus ? { terminalStatus } : {}),
  };
  const next = withTurnDeliveryBlock(previous, turnId, block);
  // Resolving a new blocker must not re-enable the pre-block suggestion,
  // even if the blocker belongs to the original reply itself.
  const held = ds.session.silentScheduleNextStep;
  if (held && (turnId === held.replyTurnId || turnId === held.scheduledTurnId || at >= held.since)) retireSilentNextStep(ds.session);
  ds.session.turnDeliveryBlocks = next;
  let saved: boolean;
  if (current?.turnId === turnId && attemptsMatch(current.dispatchAttempt, opts.dispatchAttempt)
    && current.outcome !== 'interrupted'
    && current.errorCode !== TASK_BLOCKED_ERROR_CODE && resultStillCurrent(ds, current)) {
    const { summary: _summary, ...rest } = current;
    saved = commitLastTurn(ds, { ...rest, outcome: 'no_output', errorCode: TASK_BLOCKED_ERROR_CODE });
  } else {
    saved = saveTurnDeliveryBlocks(ds, previous);
  }
  // Keep the newest unresolved block as an in-memory overlay after a failed
  // write. Restoring an older resolved row would manufacture delivery evidence.
  if (!saved) ds.session.turnDeliveryBlocks = next;
  return true;
}

/** All external blocker entry points also settle results that arrived first. */
export function noteTurnBlockedAndSettle(
  ds: DaemonSession,
  turnId: string,
  messageId?: string,
  at: number = Date.now(),
  opts: { dispatchAttempt?: number; reason?: string } = {},
): boolean {
  const raised = noteTurnBlocked(ds, turnId, messageId, at, opts);
  settlePendingTaskResults(ds, turnId, opts.dispatchAttempt);
  return raised;
}

interface ExplicitTaskReceipt {
  turnId: string;
  messageId?: string;
  responseKind?: string;
  taskDelivery?: BridgeSendMarker['taskDelivery'];
  dispatchAttempt?: number;
  sentAtMs?: number;
  previewText?: string;
}

const pendingTaskResults = new WeakMap<DaemonSession, Map<string, ExplicitTaskReceipt[]>>();

function rememberPendingTaskResult(ds: DaemonSession, receipt: ExplicitTaskReceipt): void {
  const map = pendingTaskResults.get(ds) ?? new Map<string, ExplicitTaskReceipt[]>();
  pendingTaskResults.set(ds, map);
  const rows = (map.get(receipt.turnId) ?? []).filter(row => row.messageId !== receipt.messageId);
  rows.push({ ...receipt });
  map.delete(receipt.turnId);
  map.set(receipt.turnId, rows.slice(-FINAL_TEXT_MEMORY));
  while (map.size > FINAL_TEXT_MEMORY) map.delete(map.keys().next().value!);
}

function forgetPendingTaskResult(ds: DaemonSession, turnId: string, messageId: string): void {
  const map = pendingTaskResults.get(ds);
  const rows = map?.get(turnId);
  if (!map || !rows) return;
  const remaining = rows.filter(row => row.messageId !== messageId);
  if (remaining.length > 0) map.set(turnId, remaining);
  else map.delete(turnId);
}

/**
 * 发送标记或 worker 报来的显式回复回执。阻碍回执记成阻碍；只有本轮之后另发的一条标成任务结果的
 * auxiliary 消息才解除阻碍，轮次已正常结束时把「无最终输出」补成已交付。
 */
export function noteExplicitTaskReceipt(ds: DaemonSession, receipt: ExplicitTaskReceipt): void {
  const { turnId, messageId, sentAtMs } = receipt;
  if (!turnId || !messageId || typeof sentAtMs !== 'number' || !Number.isFinite(sentAtMs)) return;
  if (receipt.taskDelivery === 'blocked') {
    noteTurnBlockedAndSettle(ds, turnId, messageId, sentAtMs, {
      ...(receipt.dispatchAttempt !== undefined ? { dispatchAttempt: receipt.dispatchAttempt } : {}),
      ...(receipt.previewText ? { reason: receipt.previewText } : {}),
    });
    return;
  }
  if (receipt.taskDelivery !== 'result' || receipt.responseKind !== 'auxiliary'
    || ds.session.status !== 'active' || isTurnOutcomeExcluded(ds, turnId)) return;
  const previous = ds.session.turnDeliveryBlocks;
  const block = previous?.[turnId];
  if (!block || !attemptsMatch(block.dispatchAttempt, receipt.dispatchAttempt)) {
    // IPC from independent paths can overtake one another. Keep a bounded copy;
    // the later blocker also consults the durable send-marker tail.
    rememberPendingTaskResult(ds, receipt);
    return;
  }
  if ((block.resolvedBy && block.resolvedByHuman !== true)
    || (block.messageId !== undefined && block.messageId === messageId) || sentAtMs <= block.at) return;
  const summary = replySummaryLine(receipt.previewText);
  const { resolvedByHuman: _human, resultSummary: _oldSummary, ...unresolved } = block;
  ds.session.turnDeliveryBlocks = {
    ...previous,
    [turnId]: { ...unresolved, resolvedBy: messageId, resolvedAt: sentAtMs, ...(summary ? { resultSummary: summary } : {}) },
  };
  const current = normalizeLastTurn(ds.session.lastTurn);
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  const completed = ((terminal && attemptsMatch(terminal.dispatchAttempt, receipt.dispatchAttempt)
    ? terminal.status : undefined) ?? block.terminalStatus) === 'completed';
  let saved: boolean;
  if (completed && current?.turnId === turnId && attemptsMatch(current.dispatchAttempt, receipt.dispatchAttempt)
    && current.outcome === 'no_output' && resultStillCurrent(ds, current)) {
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
  forgetPendingTaskResult(ds, turnId, messageId);
  remember(finalKinds, ds, turnId, {
    kind: 'answer',
    ...(receipt.dispatchAttempt !== undefined ? { dispatchAttempt: receipt.dispatchAttempt } : {}),
  });
}

/** A block that arrives after its result can still settle from the bounded
 * memory copy or the durable marker tail. Both sources use the same guard. */
function settlePendingTaskResults(ds: DaemonSession, turnId: string, dispatchAttempt?: number): void {
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (!block || block.resolvedBy || !attemptsMatch(block.dispatchAttempt, dispatchAttempt)) return;
  const pending = pendingTaskResults.get(ds)?.get(turnId) ?? [];
  const fromDisk = readSendMarkerTail(config.session.dataDir, ds.session.sessionId).filter(marker =>
    marker.turnId === turnId && marker.taskDelivery === 'result'
    && marker.deliveryKind === 'current_session_send'
    && attemptsMatch(marker.dispatchAttempt, dispatchAttempt));
  const byMessageId = new Map<string, ExplicitTaskReceipt>();
  for (const receipt of pending) {
    if (receipt.messageId) byMessageId.set(receipt.messageId, receipt);
  }
  for (const marker of fromDisk) {
    if (marker.messageId) byMessageId.set(marker.messageId, { ...marker, turnId });
  }
  const rows = [...byMessageId.values()].sort((left, right) => (left.sentAtMs ?? 0) - (right.sentAtMs ?? 0));
  for (const receipt of rows) noteExplicitTaskReceipt(ds, receipt);
}

/** A human reply acknowledges the latest live hand without becoming agent
 * result evidence. A later real auxiliary result may still deliver the turn. */
export function noteHumanTurnBlockResolved(
  ds: DaemonSession,
  messageId: string,
  at: number = Date.now(),
  preferredTurnId?: string,
): boolean {
  const previous = ds.session.turnDeliveryBlocks;
  if (!previous || !messageId || ds.session.status !== 'active') return false;
  let turnId = preferredTurnId && previous[preferredTurnId] && !previous[preferredTurnId]!.resolvedBy
    ? preferredTurnId : undefined;
  if (!turnId && !preferredTurnId) {
    const candidates = Object.entries(previous).filter(([, block]) => !block.resolvedBy)
      .sort(([, left], [, right]) => left.at - right.at);
    turnId = candidates.at(-1)?.[0];
  }
  if (!turnId) return false;
  const block = previous[turnId]!;
  if (at < block.at) return false;
  const { resultSummary: _summary, ...withoutResult } = block;
  const next = {
    ...previous,
    [turnId]: { ...withoutResult, resolvedBy: messageId, resolvedAt: at, resolvedByHuman: true as const },
  };
  ds.session.turnDeliveryBlocks = next;
  const current = normalizeLastTurn(ds.session.lastTurn);
  let saved: boolean;
  if (current?.turnId === turnId && attemptsMatch(current.dispatchAttempt, block.dispatchAttempt)
    && current.outcome === 'no_output' && current.errorCode === TASK_BLOCKED_ERROR_CODE && resultStillCurrent(ds, current)) {
    const { errorCode: _errorCode, ...rest } = current;
    saved = commitLastTurn(ds, rest);
  } else {
    saved = saveTurnDeliveryBlocks(ds, previous);
  }
  if (!saved) {
    ds.session.turnDeliveryBlocks = previous;
    return false;
  }
  remember(finalKinds, ds, turnId, {
    kind: 'diagnostic',
    ...(block.dispatchAttempt !== undefined ? { dispatchAttempt: block.dispatchAttempt } : {}),
  });
  return true;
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
  if (ds.session.silentScheduleNextStep && turnId !== ds.session.silentScheduleNextStep.replyTurnId) {
    revokeScheduledNextStep(ds);
  }
}

export function isTurnDisplacedByInput(ds: DaemonSession, turnId: string): boolean {
  const latest = latestInput.get(ds);
  if (!latest || latest.turnId === turnId) return false;
  const admitted = admittedInputs.get(ds)?.get(turnId);
  return latest.displacedTurnId === turnId || (admitted !== undefined && admitted < latest.order);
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
  if (!turnId || isTurnBlocked(ds, turnId) || finalKinds.get(ds)?.get(turnId)?.kind === 'answer') return;
  remember(finalKinds, ds, turnId, { kind: 'diagnostic' });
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
  // A quick human reply can arrive before the terminal settles. Keep the
  // receipt on the existing bounded turn record without moving the status clock.
  const answer = finalKinds.get(ds)?.get(turnId);
  if (answer?.kind === 'answer' && ds.session.scope === 'chat' && ds.session.oncallTraceDir) {
    answer.deliveredAt = (opts.now ?? Date.now)();
    answer.dispatchAttempt = opts.exactAttempt?.dispatchAttempt
      ?? (ds.turnDispatchAttemptHighWater?.turnId === turnId ? ds.turnDispatchAttemptHighWater.dispatchAttempt : undefined);
  }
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

/** Recover blockers and retire superseded suggestions from send markers after
 * a failed session write. Never infer a terminal outcome or delivery claim. */
export function recoverTurnDeliveryBlocksFromMarkers(
  session: DaemonSession['session'],
  dataDir: string,
): boolean {
  if (session.status !== 'active') return false;
  let blocks = session.turnDeliveryBlocks;
  let changed = false;
  for (const marker of readSendMarkerTail(dataDir, session.sessionId)) {
    const turnId = marker.turnId;
    const messageId = marker.messageId;
    const at = marker.sentAtMs;
    if (!turnId || !messageId || typeof at !== 'number' || !Number.isFinite(at)
      || marker.deliveryKind !== 'current_session_send' || isMaintenanceTurnId(turnId)) continue;
    const held = session.silentScheduleNextStep;
    if (held && marker.responseKind === 'final'
      && (turnId === held.scheduledTurnId || (at >= held.since && session.scheduledRuns?.[turnId]?.silent))) {
      retireSilentNextStep(session);
      changed = true;
    }
    const old = blocks?.[turnId];
    if (marker.taskDelivery === 'blocked') {
      const differentAttempt = !!old && old.dispatchAttempt !== undefined && marker.dispatchAttempt !== undefined
        && old.dispatchAttempt !== marker.dispatchAttempt;
      if (differentAttempt && marker.dispatchAttempt! < old!.dispatchAttempt!) continue;
      if (!differentAttempt && old && (old.at === at || (old.messageId !== undefined && old.messageId === messageId))) continue;
      if (!differentAttempt && old && (at < old.at || (old.resolvedAt !== undefined && at <= old.resolvedAt))) continue;
      if (session.lastTurn?.turnId === turnId && session.lastTurn.dispatchAttempt !== undefined
        && marker.dispatchAttempt !== undefined && session.lastTurn.dispatchAttempt > marker.dispatchAttempt) continue;
      if (held && (turnId === held.replyTurnId || turnId === held.scheduledTurnId || at >= held.since)) retireSilentNextStep(session);
      const reason = marker.previewText?.replace(/\s+/g, ' ').trim().slice(0, 500);
      blocks = withTurnDeliveryBlock(blocks, turnId, {
        at, messageId,
        ...(marker.dispatchAttempt !== undefined ? { dispatchAttempt: marker.dispatchAttempt } : {}),
        ...(reason ? { reason } : {}),
        ...(!differentAttempt && old?.terminalStatus ? { terminalStatus: old.terminalStatus } : {}),
      });
      changed = true;
      continue;
    }
    if (marker.taskDelivery !== 'result' || marker.responseKind !== 'auxiliary' || !old
      || !attemptsMatch(old.dispatchAttempt, marker.dispatchAttempt) || old.resolvedBy
      || (old.messageId !== undefined && old.messageId === messageId) || at <= old.at) continue;
    const summary = replySummaryLine(marker.previewText);
    blocks = {
      ...blocks,
      [turnId]: { ...old, resolvedBy: messageId, resolvedAt: at, ...(summary ? { resultSummary: summary } : {}) },
    };
    changed = true;
  }
  if (changed) session.turnDeliveryBlocks = blocks;
  return changed;
}

/** `botmux send --response-kind final` 的正文预览在 turn-sends 里，按 turnId 从尾部反查。 */
function readFinalSendText(dataDir: string, sessionId: string, turnId: string, dispatchAttempt?: number): string | undefined {
  const rows = readSendMarkerTail(dataDir, sessionId);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.turnId === turnId && attemptsMatch(row.dispatchAttempt, dispatchAttempt)
      && row.responseKind === 'final' && typeof row.previewText === 'string') {
      return row.previewText;
    }
  }
  return undefined;
}

export function readFinalSendPreview(
  dataDir: string,
  sessionId: string,
  turnId: string,
  dispatchAttempt?: number,
): string | undefined {
  return replySummaryLine(readFinalSendText(dataDir, sessionId, turnId, dispatchAttempt));
}

/** Bounded multiline reply used only as generation context, not as the dashboard summary. */
export function turnFinalText(ds: DaemonSession, turnId: string, dataDir: string): string | undefined {
  return finalFullTexts.get(ds)?.get(turnId) ?? boundedFinalText(readFinalSendText(dataDir, ds.session.sessionId, turnId));
}

export function turnFinalSummary(
  ds: DaemonSession,
  turnId: string,
  dataDir: string,
  dispatchAttempt?: number,
): string | undefined {
  // 解除阻碍的是另发的结果消息，摘要取它，不取报阻碍的那条。
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (block && attemptsMatch(block.dispatchAttempt, dispatchAttempt) && taskResultResolved(block)) return block.resultSummary;
  return finalTexts.get(ds)?.get(turnId) ?? readFinalSendPreview(dataDir, ds.session.sessionId, turnId, dispatchAttempt);
}

function commitLastTurn(ds: DaemonSession, lastTurn: SessionLastTurn): boolean {
  const sessionId = ds.session.sessionId;
  // 等待期间会话可能已经关闭：用整行写回会把已关闭的行改回 active。
  let stored;
  try { stored = getSessionForTurnWrite(ds); } catch { return false; }
  if (ds.session.status !== 'active' || !stored || stored.status !== 'active') return false;
  const previous = ds.session.lastTurn;
  if (lastTurn.outcome !== 'no_output' || lastTurn.errorCode) invalidateScheduledNextStep(ds, lastTurn.turnId);
  ds.session.lastTurn = lastTurn;
  try {
    sessionStore.updateSession(ds.session);
  } catch (err) {
    if (ds.session.lastTurn === lastTurn) ds.session.lastTurn = previous;
    logger.warn(`[${sessionId.slice(0, 8)}] turn outcome save failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  dashboardEventBus.publish({
    type: 'session.update',
    body: {
      sessionId,
      patch: {
        lastTurn,
        backgroundOnly: ds.backgroundOnly === true ? true : null,
        ...(ds.session.turnDeliveryBlocks ? { turnDeliveryBlocks: ds.session.turnDeliveryBlocks } : {}),
      },
    },
  });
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
  // Cancelled and recovery-handled turns can fold into no_output, or skip
  // writing lastTurn altogether. Preserve the distinction across restart.
  if (terminal.status !== 'completed') revokeScheduledNextStep(ds, terminal.turnId);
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
    if (marker.turnId === terminal.turnId && marker.taskDelivery
      && marker.deliveryKind === 'current_session_send'
      && attemptsMatch(marker.dispatchAttempt, terminal.dispatchAttempt)) {
      noteExplicitTaskReceipt(ds, { ...marker, turnId: terminal.turnId });
    }
  }
  const block = ds.session.turnDeliveryBlocks?.[terminal.turnId];
  const matchingBlock = block && attemptsMatch(block.dispatchAttempt, terminal.dispatchAttempt) ? block : undefined;
  const blocked = isTurnBlocked(ds, terminal.turnId, terminal.dispatchAttempt);
  const resolved = !blocked && taskResultResolved(matchingBlock);
  const humanAcknowledged = matchingBlock?.resolvedByHuman === true;
  const ownFinal = finalKinds.get(ds)?.get(terminal.turnId);
  const ownKind = ownFinal?.kind;
  const effectiveKind = ownKind ?? (fallbackTurnId ? finalKinds.get(ds)?.get(fallbackTurnId)?.kind : undefined);
  const outcome = classifyTurnOutcome(terminal, {
    recoveryHandled: opts.recoveryHandled,
    finalDelivered: terminal.status === 'completed' && !blocked && !humanAcknowledged && (resolved
      || (opts.isFinalDelivered() && effectiveKind !== 'diagnostic')),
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
  if (matchingBlock) {
    // 和本轮结果一起落盘：重启后迟到的结果回执要靠它判断这一轮是否正常结束。
    ds.session.turnDeliveryBlocks = {
      ...ds.session.turnDeliveryBlocks,
      [terminal.turnId]: { ...matchingBlock, terminalStatus: terminal.status },
    };
  }
  const fallbackDispatchAttempt = fallbackTurnId
    ? (absorbedHostForTurn(ds, terminal.turnId)?.hostDispatchAttempt ?? terminal.dispatchAttempt)
    : undefined;
  const summary = outcome === 'delivered'
    ? (turnFinalSummary(ds, terminal.turnId, dataDir, terminal.dispatchAttempt)
      ?? (fallbackTurnId ? turnFinalSummary(ds, fallbackTurnId, dataDir, fallbackDispatchAttempt) : undefined))
    : undefined;
  const deliveredAt = ownFinal?.dispatchAttempt === terminal.dispatchAttempt ? ownFinal?.deliveredAt : undefined;
  const lastTurn: SessionLastTurn = {
    turnId: terminal.turnId,
    ...(outcome === 'delivered' && deliveredAt !== undefined && deliveredAt <= at
      && (startedAt === undefined || deliveredAt >= startedAt) ? { deliveredAt } : {}),
    outcome,
    at,
    ...(terminal.dispatchAttempt !== undefined ? { dispatchAttempt: terminal.dispatchAttempt } : {}),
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
  if (isTurnDisplacedByInput(ds, turnId)) return undefined;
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
    ...(claim.dispatchAttempt !== undefined ? { dispatchAttempt: claim.dispatchAttempt } : {}),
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
  const terminal = terminalStatuses.get(ds)?.get(turnId);
  const dispatchAttempt = opts.exactAttempt?.dispatchAttempt ?? terminal?.dispatchAttempt;
  const block = ds.session.turnDeliveryBlocks?.[turnId];
  if (block?.resolvedByHuman === true && attemptsMatch(block.dispatchAttempt, dispatchAttempt)) return undefined;
  // 报了阻碍的轮，之后送达的回复（多是阻碍说明本身）不把它补成已交付。
  if (isTurnBlocked(ds, turnId, dispatchAttempt)) return undefined;
  noteAnswered(ds, turnId);
  if (terminal?.status !== 'completed'
    || (opts.exactAttempt && terminal.dispatchAttempt !== opts.exactAttempt.dispatchAttempt)) return undefined;
  const current = ds.session.lastTurn;
  const heldBack = heldBackNoOutput.get(ds);
  // 之后又来了新消息：这一轮已经不是「本轮」，补登会把它重新顶成当前结果。
  const sameTurnNoOutput = !!current && sameMergedTurnGroup(ds, current.turnId, turnId)
    && (current.turnId !== turnId || attemptsMatch(current.dispatchAttempt, dispatchAttempt))
    && current.outcome === 'no_output' && resultStillCurrent(ds, current);
  const heldBackTurn = !!heldBack && sameMergedTurnGroup(ds, heldBack.turnId, turnId) && !(ds.lastMessageAt > heldBack.at);
  if (!sameTurnNoOutput && !heldBackTurn) return undefined;
  const resolvedTurnId = sameTurnNoOutput ? current!.turnId : heldBack!.turnId;
  const resolvedDispatchAttempt = resolvedTurnId === turnId ? dispatchAttempt
    : current?.turnId === resolvedTurnId ? current.dispatchAttempt : undefined;
  // A merged host's final must still pass the target member's own block/human
  // guard; attempt numbers are compared only within one concrete turnId.
  if (isTurnBlocked(ds, resolvedTurnId, resolvedDispatchAttempt)) return undefined;
  const resolvedBlock = ds.session.turnDeliveryBlocks?.[resolvedTurnId];
  if (resolvedBlock?.resolvedByHuman === true
    && attemptsMatch(resolvedBlock.dispatchAttempt, resolvedDispatchAttempt)) return undefined;
  heldBackNoOutput.delete(ds);
  const dataDir = opts.dataDir ?? config.session.dataDir;
  const absorbedHost = absorbedHostForTurn(ds, resolvedTurnId);
  const summaryHostTurnId = absorbedHost?.hostTurnId ?? (resolvedTurnId !== turnId ? turnId : undefined);
  const summaryHostAttempt = absorbedHost?.hostDispatchAttempt ?? dispatchAttempt;
  const summary = turnFinalSummary(ds, resolvedTurnId, dataDir, resolvedDispatchAttempt)
    ?? (summaryHostTurnId && summaryHostTurnId !== resolvedTurnId
      ? turnFinalSummary(ds, summaryHostTurnId, dataDir, summaryHostAttempt) : undefined);
  const startedAt = turnStarts.get(ds)?.get(resolvedTurnId) ?? turnStarts.get(ds)?.get(turnId);
  const lastTurn: SessionLastTurn = {
    turnId: resolvedTurnId,
    outcome: 'delivered',
    at: (opts.now ?? Date.now)(),
    ...(resolvedDispatchAttempt !== undefined ? { dispatchAttempt: resolvedDispatchAttempt } : {}),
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
