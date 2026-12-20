/**
 * Private, per-bot execution history for scheduled tasks.
 *
 * Each task owns one append-ordered JSONL file under its bot's BOT_HOME. The
 * task id is never used as a path segment directly, and persisted records are
 * projected onto the public type below so prompts, Bash source/output, and
 * model output cannot be written accidentally by a wider runtime object.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { botHomePath } from '../adapters/cli/read-isolation.js';
import { config } from '../config.js';
import type { ScheduledTask } from '../types.js';
import { projectScheduleRunSessions } from './schedule-run-sessions.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

export const MAX_SCHEDULE_RUN_LOG_ENTRIES = 100;
export const MAX_SCHEDULE_RUN_LOG_ERROR_BYTES = 2 * 1024;

/** `message`: fired by a bot message matching the task's messageTrigger. */
export type ScheduleRunTrigger = 'scheduler' | 'dashboard' | 'message';
export type ScheduleRunOutcome = 'model_dispatched' | 'precondition_skipped' | 'calendar_skipped' | 'error';
export type ScheduleRunPrecondition = 'not_checked' | 'none' | 'disabled' | 'passed' | 'skipped' | 'error';
/** Per-target dispatch fact. `deferred` means this target's input was held
 *  behind a managed-runtime handoff; it is not a run-log terminal state and
 *  the run's own outcome stays unset until every target settles. */
export type ScheduleRunTargetOutcome = 'model_dispatched' | 'deferred' | 'error';

export interface ScheduleRunTargetResult {
  chatId: string;
  outcome: ScheduleRunTargetOutcome;
  error?: string;
}

/** Actual execution sessions, independent of result-delivery recipients. */
export interface ScheduleRunSession {
  sessionId: string;
  chatId: string;
  scope: 'thread' | 'chat';
  rootMessageId?: string;
  larkThreadId?: string;
  brand?: 'feishu' | 'lark';
  /**
   * Display-only evidence that a chat-scope session's exact root is a
   * materialized deferred topic (its reply-thread alias / binding). Internal
   * routing scope stays 'chat'; this only corrects the log's landing label.
   * Derived from host session evidence, never from client input.
   */
  topicBound?: boolean;
}

export interface ScheduleRunLogEntry {
  id: string;
  taskId: string;
  trigger: ScheduleRunTrigger;
  outcome: ScheduleRunOutcome;
  precondition: ScheduleRunPrecondition;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** Whether the Bash gate supplied extra prompt content; never stores it. */
  additionalPrompt: boolean;
  calendarCheck?: import('./work-calendar.js').CalendarCheck;
  errorCode?: string;
  error?: string;
  /** Per-chat dispatch results for multi-chat tasks. Absent on legacy records. */
  targetResults?: ScheduleRunTargetResult[];
  /** Frozen execution locations. Absent on records written before this field. */
  sessions?: ScheduleRunSession[];
  /** `trigger: 'message'` only: the Lark message id that fired this run. */
  triggerMessageId?: string;
  /** Preserve dispatch facts while late delivery observations correct the row. */
  deliveryFailureBaseline?: {
    outcome: ScheduleRunOutcome;
    errorCode?: string;
    error?: string;
    targetResults?: ScheduleRunTargetResult[];
  };
}

export interface ScheduleRunLogQueryOptions {
  limit?: number;
  offset?: number;
}

export interface ScheduleRunLogPage {
  logs: ScheduleRunLogEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const TRIGGERS = new Set<ScheduleRunTrigger>(['scheduler', 'dashboard', 'message']);
const OUTCOMES = new Set<ScheduleRunOutcome>([
  'model_dispatched',
  'precondition_skipped',
  'calendar_skipped',
  'error',
]);
const PRECONDITIONS = new Set<ScheduleRunPrecondition>([
  'not_checked',
  'none',
  'disabled',
  'passed',
  'skipped',
  'error',
]);
const TARGET_OUTCOMES = new Set<ScheduleRunTargetOutcome>(['model_dispatched', 'deferred', 'error']);

function assertNonEmpty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`[schedule-run-log] ${label} must be a non-empty string`);
  }
}

function isCanonicalIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function normalizeLimit(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 20;
  return Math.max(1, Math.min(Math.floor(number), MAX_SCHEDULE_RUN_LOG_ENTRIES));
}

function normalizeOffset(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.floor(number));
}

function projectTargetResults(value: unknown): ScheduleRunTargetResult[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return null;

  const results: ScheduleRunTargetResult[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.chatId !== 'string' || raw.chatId.length === 0 ||
      !TARGET_OUTCOMES.has(raw.outcome as ScheduleRunTargetOutcome) ||
      (raw.error !== undefined && typeof raw.error !== 'string')
    ) {
      return null;
    }
    results.push({
      chatId: raw.chatId,
      outcome: raw.outcome as ScheduleRunTargetOutcome,
      ...(raw.error !== undefined
        ? { error: truncateUtf8(raw.error, MAX_SCHEDULE_RUN_LOG_ERROR_BYTES) }
        : {}),
    });
  }
  return results;
}

/** `<BOT_HOME>/schedule-runs`, kept private to the owning bot. */
export function scheduleRunLogDirectory(
  appId: string,
  dataDir: string = config.session.dataDir,
): string {
  assertNonEmpty(appId, 'appId');
  assertNonEmpty(dataDir, 'dataDir');
  return join(botHomePath(dirname(dataDir), appId), 'schedule-runs');
}

/** Exported for callers/tests; the returned filename contains no raw task id. */
export function scheduleRunLogPath(
  taskId: string,
  appId: string,
  dataDir: string = config.session.dataDir,
): string {
  assertNonEmpty(taskId, 'taskId');
  const digest = createHash('sha256').update(taskId, 'utf8').digest('hex');
  return join(scheduleRunLogDirectory(appId, dataDir), `${digest}.jsonl`);
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`[schedule-run-log] storage path is not a real directory: ${path}`);
  }
  chmodSync(path, 0o700);
}

function assertRegularFile(path: string): boolean {
  if (!existsSync(path)) return false;
  let stat: import('node:fs').Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`[schedule-run-log] storage path is not a real file: ${path}`);
  }
  return true;
}

function projectCalendarCheck(value: unknown): ScheduleRunLogEntry['calendarCheck'] {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.calendar !== 'string' || typeof raw.reason !== 'string'
    || !['working', 'rest', 'error', 'bypassed'].includes(String(raw.status))) return undefined;
  return { calendar: raw.calendar, status: raw.status as 'working' | 'rest' | 'error' | 'bypassed',
    ...(raw.dayType === 'workday' || raw.dayType === 'restday' ? { dayType: raw.dayType } : {}),
    ...(typeof raw.matches === 'boolean' ? { matches: raw.matches } : {}),
    ...(raw.displayNames && typeof raw.displayNames === 'object' ? { displayNames: Object.fromEntries(Object.entries(raw.displayNames).filter(([key, value]) => ['zh', 'en'].includes(key) && typeof value === 'string' && value.length <= 120)) } : {}),
    reason: raw.reason as NonNullable<ScheduleRunLogEntry['calendarCheck']>['reason'],
    ...(typeof raw.date === 'string' ? { date: raw.date } : {}),
    ...(typeof raw.timeZone === 'string' ? { timeZone: raw.timeZone } : {}) };
}

function projectEntry(value: unknown, expectedTaskId?: string): ScheduleRunLogEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const targetResults = projectTargetResults(raw.targetResults);
  const sessions = projectScheduleRunSessions(raw.sessions);
  const baseline = raw.deliveryFailureBaseline as ScheduleRunLogEntry['deliveryFailureBaseline'];
  const baselineTargets = baseline ? projectTargetResults(baseline.targetResults) : undefined;
  if (
    typeof raw.id !== 'string' || raw.id.length === 0 ||
    typeof raw.taskId !== 'string' || raw.taskId.length === 0 ||
    (expectedTaskId !== undefined && raw.taskId !== expectedTaskId) ||
    !TRIGGERS.has(raw.trigger as ScheduleRunTrigger) ||
    !OUTCOMES.has(raw.outcome as ScheduleRunOutcome) ||
    !PRECONDITIONS.has(raw.precondition as ScheduleRunPrecondition) ||
    !isCanonicalIsoDate(raw.startedAt) ||
    !isCanonicalIsoDate(raw.finishedAt) ||
    typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0 ||
    typeof raw.additionalPrompt !== 'boolean' ||
    (raw.errorCode !== undefined && typeof raw.errorCode !== 'string') ||
    (raw.error !== undefined && typeof raw.error !== 'string') ||
    (raw.triggerMessageId !== undefined
      && (typeof raw.triggerMessageId !== 'string' || !/^om_[A-Za-z0-9_-]{1,128}$/.test(raw.triggerMessageId))) ||
    targetResults === null || (baseline && (!OUTCOMES.has(baseline.outcome)
      || (baseline.errorCode !== undefined && typeof baseline.errorCode !== 'string')
      || (baseline.error !== undefined && typeof baseline.error !== 'string') || baselineTargets === null))
  ) {
    return undefined;
  }

  return {
    id: raw.id,
    taskId: raw.taskId,
    trigger: raw.trigger as ScheduleRunTrigger,
    outcome: raw.outcome as ScheduleRunOutcome,
    precondition: raw.precondition as ScheduleRunPrecondition,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    durationMs: raw.durationMs,
    additionalPrompt: raw.additionalPrompt,
    ...(projectCalendarCheck(raw.calendarCheck) ? { calendarCheck: projectCalendarCheck(raw.calendarCheck)! } : {}),
    ...(raw.errorCode !== undefined ? { errorCode: raw.errorCode } : {}),
    ...(raw.error !== undefined
      ? { error: truncateUtf8(raw.error, MAX_SCHEDULE_RUN_LOG_ERROR_BYTES) }
      : {}),
    ...(targetResults !== undefined ? { targetResults } : {}),
    ...(sessions ? { sessions } : {}),
    ...(typeof raw.triggerMessageId === 'string' ? { triggerMessageId: raw.triggerMessageId } : {}),
    ...(baseline ? { deliveryFailureBaseline: { outcome: baseline.outcome,
      ...(baseline.errorCode !== undefined ? { errorCode: baseline.errorCode } : {}),
      ...(baseline.error !== undefined ? { error: truncateUtf8(baseline.error, MAX_SCHEDULE_RUN_LOG_ERROR_BYTES) } : {}),
      ...(baselineTargets != null ? { targetResults: baselineTargets } : {}) } } : {}),
  };
}

function normalizeEntry(entry: ScheduleRunLogEntry): ScheduleRunLogEntry {
  const normalized = projectEntry(entry, entry.taskId);
  if (!normalized) throw new Error('[schedule-run-log] entry failed schema validation');
  return normalized;
}

function readEntries(path: string, taskId: string): ScheduleRunLogEntry[] {
  if (!assertRegularFile(path)) return [];
  const entries: ScheduleRunLogEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      const entry = projectEntry(JSON.parse(line), taskId);
      if (entry) entries.push(entry);
    } catch {
      // A torn/manual/corrupt line must not hide the remaining history.
    }
  }
  return entries;
}

function serialize(entries: readonly ScheduleRunLogEntry[]): string {
  if (entries.length === 0) return '';
  return `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`;
}

/**
 * Append one record and retain only the latest 100 valid records. The complete
 * read/append/trim/replace transaction is serialized across daemon processes.
 */
export function appendScheduleRunLog(
  entry: ScheduleRunLogEntry,
  appId: string,
  dataDir: string = config.session.dataDir,
): ScheduleRunLogEntry {
  const normalized = normalizeEntry(entry);
  appendEntries(normalized.taskId, [normalized], appId, dataDir, false);
  return normalized;
}

/** If clearing a committed batch keeps failing, never insert a trimmed
 * receipt again. Native claims are serial and always settle as dispatched or
 * failed. Their ordinal, unlike wall time, survives a host clock reset. */
export function retainedNativeScheduleLogs(task: ScheduledTask, entry?: ScheduleRunLogEntry) {
  const completed = (task.runStats?.dispatched ?? 0) + (task.runStats?.failed ?? 0);
  const runNumber = completed + (task.lastStatus === 'running' ? 1 : 0);
  const pending = (task.nativePendingLogs ?? []).filter(row => row.runNumber > runNumber - MAX_SCHEDULE_RUN_LOG_ENTRIES);
  if (entry && !pending.some(row => row.id === entry.id)) pending.push({ ...entry, runNumber });
  return pending;
}

/** Recover a single task's oldest-first receipts in one locked rewrite.
 * A crash between committing the file and clearing the pending batch must
 * neither duplicate a receipt nor displace newer retained records. */
export function appendMissingScheduleRunLogs(
  taskId: string,
  pending: readonly ScheduleRunLogEntry[],
  appId: string,
  dataDir: string = config.session.dataDir,
): void {
  const batch = pending.map(entry => {
    if (entry.taskId !== taskId) throw new Error('[schedule-run-log] task mismatch');
    return normalizeEntry(entry);
  });
  appendEntries(taskId, batch, appId, dataDir, true);
}

function appendEntries(
  taskId: string, incoming: ScheduleRunLogEntry[], appId: string, dataDir: string, deduplicate: boolean,
): void {
  const path = scheduleRunLogPath(taskId, appId, dataDir);
  ensurePrivateDirectory(dirname(path));
  withFileLockSync(path, () => {
    const entries = readEntries(path, taskId);
    const known = deduplicate ? new Set(entries.map(entry => entry.id)) : undefined;
    const before = entries.length;
    for (const entry of incoming) {
      if (known?.has(entry.id)) continue;
      entries.push(entry);
      known?.add(entry.id);
    }
    if (before === entries.length) return;
    const retained = entries.slice(-MAX_SCHEDULE_RUN_LOG_ENTRIES);
    atomicWriteFileSync(path, serialize(retained), {
      mode: 0o600,
      followTargetSymlink: false,
    });
  });
}

/**
 * Turn one recorded run into an error after the fact. A run is logged when its
 * model turn is dispatched, before the CLI has taken the prompt; a hidden
 * schedule run that later proves undelivered must not keep reading as
 * dispatched. Multi-chat runs mark only `chatId`'s result. Returns false when
 * the record is gone (trimmed history, deleted task).
 */
export function markScheduleRunLogFailed(
  taskId: string,
  runId: string,
  failure: { errorCode: string; error: string; chatId?: string },
  appId: string,
  dataDir: string = config.session.dataDir,
): boolean {
  const path = scheduleRunLogPath(taskId, appId, dataDir);
  if (!existsSync(dirname(path))) return false;
  return withFileLockSync(path, () => {
    const entries = readEntries(path, taskId);
    const index = entries.findIndex(entry => entry.id === runId);
    if (index < 0) return false;
    const entry = entries[index]!;
    const targetResults = entry.targetResults && failure.chatId
      ? entry.targetResults.map(result => (result.chatId === failure.chatId
        ? { chatId: result.chatId, outcome: 'error' as const, error: failure.error }
        : result))
      : entry.targetResults;
    entries[index] = normalizeEntry({
      ...entry,
      ...(failure.errorCode.startsWith('schedule_send_') ? { deliveryFailureBaseline:
        entry.deliveryFailureBaseline ?? { outcome: entry.outcome, errorCode: entry.errorCode,
          error: entry.error, targetResults: entry.targetResults } } : {}),
      outcome: 'error',
      errorCode: failure.errorCode,
      error: failure.error,
      ...(targetResults ? { targetResults } : {}),
    });
    atomicWriteFileSync(path, serialize(entries), {
      mode: 0o600,
      followTargetSymlink: false,
    });
    return true;
  });
}

/** Reconcile a real receipt without erasing another target's delivery failure. */
export function markScheduleRunLogDelivered(
  taskId: string, runId: string, chatId: string, appId: string,
  dataDir: string = config.session.dataDir,
): boolean {
  const path = scheduleRunLogPath(taskId, appId, dataDir);
  if (!existsSync(dirname(path))) return false;
  return withFileLockSync(path, () => {
    const entries = readEntries(path, taskId);
    const index = entries.findIndex(entry => entry.id === runId);
    if (index < 0) return false;
    const entry = entries[index]!;
    const baseline = entry.deliveryFailureBaseline;
    if (!baseline) return true;
    const targets = entry.targetResults?.map(target => target.chatId === chatId
      ? baseline.targetResults?.find(original => original.chatId === chatId) ?? target : target);
    const remaining = targets?.find(target => {
      const original = baseline.targetResults?.find(candidate => candidate.chatId === target.chatId);
      return target.outcome === 'error' && (original?.outcome !== 'error' || original.error !== target.error);
    });
    entries[index] = normalizeEntry(remaining
      ? { ...entry, targetResults: targets, error: remaining.error }
      : { ...entry, ...baseline, targetResults: targets,
          error: baseline.error, errorCode: baseline.errorCode, deliveryFailureBaseline: undefined });
    atomicWriteFileSync(path, serialize(entries), { mode: 0o600, followTargetSymlink: false });
    return true;
  });
}

/** Query one task's retained history, newest append first. */
export function queryScheduleRunLogs(
  taskId: string,
  opts: ScheduleRunLogQueryOptions,
  appId: string,
  dataDir: string = config.session.dataDir,
): ScheduleRunLogPage {
  const limit = normalizeLimit(opts?.limit);
  const offset = normalizeOffset(opts?.offset);
  const path = scheduleRunLogPath(taskId, appId, dataDir);
  const logs = readEntries(path, taskId).slice(-MAX_SCHEDULE_RUN_LOG_ENTRIES).reverse();
  return {
    logs: logs.slice(offset, offset + limit),
    total: logs.length,
    limit,
    offset,
    hasMore: offset + limit < logs.length,
  };
}

/** Host-side provenance for pre-trigger scheduledRun rows. Missing history is
 * different from a read failure: callers may retain on the latter, but must not
 * guess scheduler/dashboard semantics on the former. */
export function findScheduleRunTrigger(
  taskId: string,
  runId: string,
  appId: string,
  dataDir: string = config.session.dataDir,
): ScheduleRunTrigger | undefined {
  return queryScheduleRunLogs(taskId, { limit: MAX_SCHEDULE_RUN_LOG_ENTRIES }, appId, dataDir)
    .logs.find(entry => entry.id === runId)?.trigger;
}

/** Delete only the selected task's history. Returns whether a file existed. */
export function removeScheduleRunLogs(
  taskId: string,
  appId: string,
  dataDir: string = config.session.dataDir,
): boolean {
  const path = scheduleRunLogPath(taskId, appId, dataDir);
  if (!existsSync(dirname(path))) return false;
  return withFileLockSync(path, () => {
    if (!assertRegularFile(path)) return false;
    unlinkSync(path);
    return true;
  });
}
