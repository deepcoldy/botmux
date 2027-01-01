/**
 * 回退确认卡的共享动作与执行入口（`/rewind <n>` 预览卡与撤回提示卡共用）。
 *
 * 卡片回调里只带非身份字段（序号 + checkpoint 的 uuid/offset），执行前在锁内
 * 重新解析 transcript、重扫检查点并校验身份与序号，避免卡片过期后误删后续轮次。
 */
import { getBot } from '../bot-registry.js';
import { REWIND_CHECKPOINT_LIMIT, scanClaudeTranscriptCheckpoints, type RewindCheckpoint, type RewindResult } from './context-rewind.js';
import { isRemoteBackendSession } from './persistent-backend.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { executeClaudeRewind, resolveClaudeRewindTranscript } from './session-rewind.js';
import { isSharedAdoptSession } from './shared-adopt.js';
import { isSessionTransferring } from './worker-pool.js';
import type { DaemonSession } from './types.js';

export const REWIND_CONFIRM_ACTION = 'rewind_confirm';
export const REWIND_CANCEL_ACTION = 'rewind_cancel';

export type RewindConfirmKind = 'manual' | 'recall';

export interface PendingRewindPreview {
  index: number;
  target: RewindCheckpoint;
}

/** `/rewind <n>` 预览过的目标（按 botmux sessionId）。文字 confirm 与确认卡
 *  共用同一份状态：卡片取消/确认后文字 confirm 不能再按旧预览执行。 */
const pendingRewindPreviews = new Map<string, PendingRewindPreview>();

export function setPendingRewindPreview(sessionId: string, preview: PendingRewindPreview): void {
  pendingRewindPreviews.set(sessionId, preview);
}

export function getPendingRewindPreview(sessionId: string): PendingRewindPreview | undefined {
  return pendingRewindPreviews.get(sessionId);
}

/** Clear a pending preview; when `expected` is given, only clear it if the
 *  pending entry still points at the same checkpoint (a newer preview stays). */
export function clearPendingRewindPreview(
  sessionId: string,
  expected?: { index: number; uuid?: string; offset?: number },
): void {
  const pending = pendingRewindPreviews.get(sessionId);
  if (!pending) return;
  if (expected) {
    if (pending.index !== expected.index) return;
    const sameTarget = expected.uuid
      ? pending.target.uuid === expected.uuid
      : expected.offset !== undefined && pending.target.offset === expected.offset;
    if (!sameTarget) return;
  }
  pendingRewindPreviews.delete(sessionId);
}

/** Test isolation hook. */
export function resetPendingRewindPreviewsForTest(): void {
  pendingRewindPreviews.clear();
}

export interface RewindConfirmTarget {
  index: number;
  uuid?: string;
  offset?: number;
}

export type RewindConfirmOutcome =
  | { status: 'done'; result: RewindResult; cleanupError?: string }
  | { status: 'busy' }
  | { status: 'moved' }
  | { status: 'before_compaction'; index: number }
  | { status: 'first_turn'; index: number }
  | { status: 'unsupported'; cliName: string }
  | { status: 'no_transcript' }
  | { status: 'gone' }
  | { status: 'failed'; error: string };

export function claudeRewindSupport(ds: DaemonSession): { supported: true } | { supported: false; cliName: string } {
  let cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  if (!cliId) {
    try { cliId = getBot(ds.larkAppId).config.cliId; } catch { cliId = undefined; }
  }
  if (cliId !== 'claude-code' || isRemoteBackendSession(ds) || isSharedAdoptSession(ds) || ds.adoptedFrom) {
    return { supported: false, cliName: cliId ?? 'unknown' };
  }
  return { supported: true };
}

export function isRewindSessionBusy(ds: DaemonSession): boolean {
  if (isSessionTransferring(ds) || hasProtectedSessionMutationOwnership(ds)) return true;
  const screen = ds.lastScreenStatus;
  return !!ds.worker && !ds.worker.killed && screen !== 'idle' && screen !== 'limited';
}

/** Re-scan and execute the exact checkpoint a confirmation card was rendered for. */
export async function runRewindConfirmation(input: {
  activeSessions: Map<string, DaemonSession>;
  sessionId: string;
  expected: RewindConfirmTarget;
  kind: RewindConfirmKind;
  dataDir: string;
  logTag?: string;
}): Promise<RewindConfirmOutcome> {
  const { expected } = input;
  if (!Number.isInteger(expected.index) || expected.index < 1 || expected.index > REWIND_CHECKPOINT_LIMIT) {
    return { status: 'moved' };
  }
  const ds = [...input.activeSessions.values()].find(
    candidate => candidate.session.sessionId === input.sessionId && candidate.session.status === 'active',
  );
  if (!ds) return { status: 'gone' };
  const support = claudeRewindSupport(ds);
  if (!support.supported) return { status: 'unsupported', cliName: support.cliName };
  if (isRewindSessionBusy(ds)) return { status: 'busy' };
  const transcript = resolveClaudeRewindTranscript(ds, input.dataDir);
  if (!transcript) return { status: 'no_transcript' };

  let checkpoints: RewindCheckpoint[];
  try {
    checkpoints = scanClaudeTranscriptCheckpoints(transcript.jsonl, 50, transcript.scope);
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
  const target = expected.uuid
    ? checkpoints.find(checkpoint => checkpoint.uuid === expected.uuid)
    : expected.offset !== undefined
      ? checkpoints.find(checkpoint => checkpoint.offset === expected.offset)
      : undefined;
  // 卡片渲染后又有新一轮落盘会改变序号；按身份找不到或序号漂移都按 moved 拒绝。
  if (!target || target.index !== expected.index) return { status: 'moved' };
  if (target.beforeCompaction) return { status: 'before_compaction', index: target.index };
  if (!target.resumable) return { status: 'first_turn', index: target.index };

  let outcome: Awaited<ReturnType<typeof executeClaudeRewind>>;
  try {
    outcome = await executeClaudeRewind({
      activeSessions: input.activeSessions,
      sessionId: input.sessionId,
      expected: { index: target.index, target },
      transcript,
      dataDir: input.dataDir,
      logTag: input.logTag ?? input.sessionId.substring(0, 8),
    });
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
  if (outcome.ok) {
    return {
      status: 'done',
      result: outcome.result,
      ...(outcome.cleanupError ? { cleanupError: outcome.cleanupError } : {}),
    };
  }
  if (outcome.code === 'gone') return { status: 'gone' };
  if (outcome.code === 'busy') return { status: 'busy' };
  if (outcome.code === 'moved') return { status: 'moved' };
  return { status: 'failed', error: outcome.error ?? 'unknown' };
}
