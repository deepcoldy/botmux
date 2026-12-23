import { randomUUID } from 'node:crypto';

export type MessageListenerRunPreviewState = 'triggered' | 'running' | 'replied' | 'completed' | 'failed';

export interface MessageListenerRunPreviewResult {
  runId: string;
  messageId: string;
  ok: boolean;
  state: MessageListenerRunPreviewState;
  action?: string;
  sessionId?: string;
  triggerId?: string;
  error?: string;
  replyMessageId?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface MessageListenerRunPreviewRecord {
  runId: string;
  larkAppId: string;
  chatId: string;
  createdAt: string;
  updatedAt: string;
  results: MessageListenerRunPreviewResult[];
}

const RUN_TTL_MS = 60 * 60 * 1000;
const MAX_RUNS = 200;
// Capacity eviction must not delete a run in the instant it turns terminal:
// the dashboard polls every 1500ms and the terminal snapshot has to survive
// the next read even when a global prune is triggered by another run's GET or
// a new run creation. 30s is ~20 poll intervals, covering the final poll and
// interleaved prunes; terminal records are still reclaimed by the 1h TTL.
export const CAPACITY_TERMINAL_GRACE_MS = 30_000;

const runs = new Map<string, MessageListenerRunPreviewRecord>();
const turnIndex = new Map<string, { runId: string; messageId: string }>();

function nowIso(): string {
  return new Date().toISOString();
}

function isTerminalRun(run: MessageListenerRunPreviewRecord): boolean {
  return run.results.every(result =>
    result.state === 'replied' || result.state === 'completed' || result.state === 'failed');
}

function deleteRun(runId: string, run: MessageListenerRunPreviewRecord): void {
  runs.delete(runId);
  for (const result of run.results) {
    if (result.triggerId) turnIndex.delete(result.triggerId);
  }
}

function prune(): void {
  const cutoff = Date.now() - RUN_TTL_MS;
  for (const [runId, run] of runs) {
    // A batch with rows still in flight can outlive the TTL (long agent turns
    // or delayed worker events). Evicting it here would drop the record and its
    // turnIndex before the terminal event arrives, so the completion could
    // never be written back and the page would stay on a stale pending state.
    if (!isTerminalRun(run)) continue;
    if (Date.parse(run.updatedAt) < cutoff) deleteRun(runId, run);
  }
  // Capacity pressure reclaims finished runs first (Map insertion order makes
  // the first reclaimable candidate the oldest). A run that just turned terminal
  // is kept for CAPACITY_TERMINAL_GRACE_MS: the polling dashboard must be able
  // to read its final snapshot even when this global prune is triggered by
  // another run's status GET or by a new batch creation. Active runs are never
  // evicted because their turnIndex still has to route the eventual event.
  const capacityCutoff = Date.now() - CAPACITY_TERMINAL_GRACE_MS;
  while (runs.size > MAX_RUNS) {
    let oldestReclaimableRunId: string | undefined;
    for (const [runId, run] of runs) {
      if (isTerminalRun(run) && Date.parse(run.updatedAt) <= capacityCutoff) {
        oldestReclaimableRunId = runId;
        break;
      }
    }
    if (oldestReclaimableRunId === undefined) break;
    const run = runs.get(oldestReclaimableRunId);
    if (run) deleteRun(oldestReclaimableRunId, run);
  }
}

export function createMessageListenerRunPreview(
  larkAppId: string,
  chatId: string,
  messageIds: string[],
): MessageListenerRunPreviewRecord {
  prune();
  const at = nowIso();
  const runId = `mlrp_${randomUUID()}`;
  const record: MessageListenerRunPreviewRecord = {
    runId,
    larkAppId,
    chatId,
    createdAt: at,
    updatedAt: at,
    results: messageIds.map(messageId => ({
      runId,
      messageId,
      ok: true,
      state: 'triggered',
      createdAt: at,
      updatedAt: at,
    })),
  };
  runs.set(runId, record);
  return cloneRun(record);
}

export function createMessageListenerRunPreviewTurnId(): string {
  return `mlrp_turn_${randomUUID()}`;
}

function findResult(runId: string, messageId: string): MessageListenerRunPreviewResult | undefined {
  return runs.get(runId)?.results.find(result => result.messageId === messageId);
}

function touchRun(run: MessageListenerRunPreviewRecord, at: string): void {
  run.updatedAt = at;
}

export function markMessageListenerRunPreviewTriggered(
  runId: string,
  messageId: string,
  update: {
    action?: string;
    sessionId?: string;
    triggerId?: string;
  },
): MessageListenerRunPreviewResult | null {
  const run = runs.get(runId);
  const result = run?.results.find(item => item.messageId === messageId);
  if (!run || !result) return null;
  const at = nowIso();
  // Worker events can arrive before the trigger call returns. Enrich the
  // admission record without rewinding running or terminal state.
  if (update.action !== undefined) result.action = update.action;
  if (update.sessionId !== undefined) result.sessionId = update.sessionId;
  if (update.triggerId !== undefined) result.triggerId = update.triggerId;
  result.updatedAt = at;
  touchRun(run, at);
  if (update.triggerId) turnIndex.set(update.triggerId, { runId, messageId });
  return { ...result };
}

export function markMessageListenerRunPreviewRunning(triggerId: string): MessageListenerRunPreviewResult | null {
  const ref = turnIndex.get(triggerId);
  if (!ref) return null;
  const run = runs.get(ref.runId);
  const result = findResult(ref.runId, ref.messageId);
  if (!run || !result || result.state === 'replied' || result.state === 'completed' || result.state === 'failed') return null;
  const at = nowIso();
  result.state = 'running';
  result.updatedAt = at;
  touchRun(run, at);
  return { ...result };
}

export function markMessageListenerRunPreviewReplied(
  triggerId: string,
  update: {
    sessionId?: string;
    replyMessageId?: string;
  } = {},
): MessageListenerRunPreviewResult | null {
  const ref = turnIndex.get(triggerId);
  if (!ref) return null;
  const run = runs.get(ref.runId);
  const result = findResult(ref.runId, ref.messageId);
  if (!run || !result || result.state === 'completed' || result.state === 'failed') return null;
  const at = nowIso();
  result.ok = true;
  result.state = 'replied';
  if (update.sessionId) result.sessionId = update.sessionId;
  if (update.replyMessageId) result.replyMessageId = update.replyMessageId;
  result.error = undefined;
  result.finishedAt = at;
  result.updatedAt = at;
  touchRun(run, at);
  return { ...result };
}

/** Completion without a source-group reply is a successful execution, not a delivery. */
export function markMessageListenerRunPreviewCompleted(triggerId: string): MessageListenerRunPreviewResult | null {
  const ref = turnIndex.get(triggerId);
  if (!ref) return null;
  const run = runs.get(ref.runId);
  const result = findResult(ref.runId, ref.messageId);
  if (!run || !result || result.state === 'failed' || result.state === 'completed') return null;
  const at = nowIso();
  result.ok = true;
  result.state = 'completed';
  result.error = undefined;
  result.finishedAt = at;
  result.updatedAt = at;
  touchRun(run, at);
  return { ...result };
}

export function markMessageListenerRunPreviewFailed(
  triggerIdOrRunId: string,
  update: {
    messageId?: string;
    sessionId?: string;
    error?: string;
  } = {},
): MessageListenerRunPreviewResult | null {
  const ref = update.messageId
    ? { runId: triggerIdOrRunId, messageId: update.messageId }
    : turnIndex.get(triggerIdOrRunId);
  if (!ref) return null;
  const run = runs.get(ref.runId);
  const result = findResult(ref.runId, ref.messageId);
  if (!run || !result || result.state === 'replied' || result.state === 'completed') return null;
  const at = nowIso();
  result.ok = false;
  result.state = 'failed';
  if (update.sessionId) result.sessionId = update.sessionId;
  result.error = update.error;
  result.finishedAt = at;
  result.updatedAt = at;
  touchRun(run, at);
  return { ...result };
}

export function getMessageListenerRunPreview(runId: string): MessageListenerRunPreviewRecord | null {
  prune();
  const run = runs.get(runId);
  return run ? cloneRun(run) : null;
}

export function clearMessageListenerRunPreviewStore(): void {
  runs.clear();
  turnIndex.clear();
}

function cloneRun(run: MessageListenerRunPreviewRecord): MessageListenerRunPreviewRecord {
  return {
    ...run,
    results: run.results.map(result => ({ ...result })),
  };
}
