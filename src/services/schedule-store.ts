import { withManagedDirectories } from './managed-directory-retention.js';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { dashboardEventBus } from '../core/dashboard-events.js';
import { computeInputHash } from '../utils/canonical-input-hash.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { fsyncDirectorySyncPortable } from '../utils/fs-durability.js';
import { botHomePath } from '../adapters/cli/read-isolation.js';
import type { ScheduledTask, ParsedSchedule, ScheduleDeferredTargetState, ScheduleExecutionPosition, ScheduleNotifyEvent, ScheduleRunStats, ScheduledTaskDeferredContext, ScheduledTaskDeferredRun, ScheduleUntilDone } from '../types.js';
import { normalizeMessageTrigger, normalizeMessageTriggerState } from '../core/schedule-message-trigger-shape.js';
import { parseScheduleRunAsClaim } from '../core/schedule-run-as.js';
import { normalizeScheduleResultDelivery, type ScheduleResultDelivery } from '../core/schedule-result-targets.js';
import { assertScheduleTaskGeneration } from '../core/schedule-task-generation.js';
import {
  absorbLegacyFailureStats,
  normalizeScheduleNotify,
  normalizeUntilDone,
  recordRunOutcome,
  releaseUntilDoneFinalRun,
  SCHEDULE_FAILING_THRESHOLD,
  settleUntilDoneRun,
  settleUntilDoneSkip,
} from './schedule-until-done.js';

/** Whose identity a new task's scheduled turns run as. Every creation path
 *  states it: a human creator, or no user identity at all. */
export type ScheduleOwner =
  | { kind: 'human'; openId: string; unionId?: string }
  | { kind: 'ownerless' };

/** Reasoning levels a task may pin. Mirrors CODEX_REASONING_EFFORTS; spelled out
 *  here because this module is the storage layer and must not depend on the CLI
 *  adapter services. */
export type ScheduleReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

const SCHEDULE_REASONING_EFFORTS: readonly ScheduleReasoningEffort[] = [
  'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
];

export function isScheduleReasoningEffort(value: unknown): value is ScheduleReasoningEffort {
  return typeof value === 'string'
    && SCHEDULE_REASONING_EFFORTS.includes(value as ScheduleReasoningEffort);
}

// ─── Idempotency types (events doc v0.1.2 §2.2) ─────────────────────────────

/**
 * Raised by `createTask` when an `id` is supplied but a task already exists
 * with that id AND its canonical input differs from the incoming params.
 *
 * Workflow runtime uses this to detect "same attempt asked to create a
 * different schedule" — a sign the attempt is being mutated (forbidden by
 * attempt-immutability rule, events doc §4.2).
 */
export class IdempotencyConflictError extends Error {
  readonly taskId: string;
  readonly existingInputHash: string;
  readonly incomingInputHash: string;
  constructor(detail: {
    taskId: string;
    existingInputHash: string;
    incomingInputHash: string;
  }) {
    super(
      `IdempotencyConflict: schedule task ${detail.taskId} exists with different canonical input ` +
        `(existing=${detail.existingInputHash.substring(0, 18)}…, incoming=${detail.incomingInputHash.substring(0, 18)}…)`,
    );
    this.name = 'IdempotencyConflictError';
    this.taskId = detail.taskId;
    this.existingInputHash = detail.existingInputHash;
    this.incomingInputHash = detail.incomingInputHash;
  }
}

/**
 * Canonical schedule input used for create-or-return-identical comparison.
 *
 * Includes only the fields that callers control as task **input** (events
 * doc v0.1.2 §3.5 ScheduleCanonicalInput).  Excludes:
 *   - `creator*` (audit metadata, not input)
 *   - `enabled`, `nextRunAt`, `lastRunAt`, `lastStatus`, `lastRunId`, `lastError`,
 *     `lastDeliveryError` (runtime state, mutates over task lifetime)
 *   - `createdAt` (metadata)
 *   - `repeat.completed` (counter, mutates per run)
 *   - `parsed.display` (UI-facing string, redundant given `expr`/`runAt`)
 *
 * Codex round 4 finding 4: `parsed` is NOT purely derived for one-shot or
 * relative schedules.  `30m`/`2h`/`明天9:00`/`5分钟后` etc compute a
 * concrete `runAt` at parse time using "now"; if a workflow retry re-
 * parses the same raw `schedule`, it gets a different `runAt`.  So the
 * canonical input freezes the resolved schedule shape (`parsed.kind` and
 * whichever of `parsed.runAt`/`parsed.minutes`/`parsed.expr` applies).
 */
export function canonicalScheduleInput(t: {
  calendar?: string;
  calendarDayType?: import('./work-calendar.js').CalendarDayType;
  name: string;
  schedule: string;
  parsed?: ParsedSchedule;
  prompt: string;
  workingDir: string;
  chatId: string;
  nativeGroupRevision?: string;
  chatIds?: readonly string[];
  chatType?: 'group' | 'p2p' | 'topic_group';
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  executionPosition?: ScheduleExecutionPosition;
  topicTitle?: string;
  larkAppId?: string;
  repeat?: { times: number | null; completed?: number };
  deliver?: 'origin' | 'local' | 'new-topic';
  silent?: boolean;
  resultDelivery?: ScheduleResultDelivery;
  followActive?: boolean;
  model?: string;
  reasoningEffort?: ScheduleReasoningEffort;
  /** Human creator whose scheduled turns authenticate workflow commands (see
   *  scheduled-turn-provenance). Part of canonical input: the same workflow
   *  attempt run as a different creator is a different schedule. */
  ownerOpenId?: string;
  /** Talk-only creator marker (see ScheduledTask.ownerAccess). Part of
   *  canonical input so an administrator-shaped and a talker-shaped task with
   *  the same id never read as the same request. */
  ownerAccess?: 'talk';
  untilDone?: Pick<ScheduleUntilDone, 'deadline' | 'retryMinutes'>;
  notify?: readonly ScheduleNotifyEvent[];
}): unknown {
  const targets = normalizeScheduleChatTargets({ chatId: t.chatId, chatIds: t.chatIds });
  return {
    calendar: t.calendar,
    calendarDayType: t.calendar && t.calendarDayType !== 'workday' ? t.calendarDayType : undefined,
    name: t.name,
    schedule: t.schedule,
    parsed: t.parsed
      ? {
          kind: t.parsed.kind,
          // Only one of these is present per parsed.kind, but inlining all
          // three keeps the canonical shape uniform — `undefined` slots are
          // dropped by `computeInputHash` upstream.
          runAt: t.parsed.runAt,
          minutes: t.parsed.minutes,
          expr: t.parsed.expr,
        }
      : undefined,
    prompt: t.prompt,
    workingDir: t.workingDir,
    chatId: targets.chatId,
    nativeGroupRevision: t.nativeGroupRevision,
    // Keep this absent for old and single-chat tasks. `computeInputHash`
    // drops the undefined property, preserving their historical canonical
    // JSON and hash byte-for-byte; multi-chat routing remains canonical input.
    chatIds: targets.chatIds,
    // This changes how the future worker session replies (especially P2P), so
    // it is provider input rather than advisory display metadata.
    chatType: t.chatType,
    rootMessageId: t.rootMessageId,
    scope: t.scope,
    executionPosition: t.executionPosition,
    topicTitle: t.topicTitle,
    larkAppId: t.larkAppId,
    // Strip `completed` — it mutates after the task starts running, but
    // `times` is the durable user intent.
    repeat: t.repeat ? { times: t.repeat.times } : undefined,
    deliver: t.deliver === 'local' ? 'local' : 'origin',
    // `silent: false`/absent normalizes to undefined (dropped by
    // computeInputHash) so pre-existing tasks keep their canonical hash.
    silent: t.silent === true ? true : undefined,
    // Historical mixed targets remain readable/hash-compatible; new writes
    // and execution validate the mutually exclusive destination rule.
    resultDelivery: normalizeScheduleResultDelivery(t.resultDelivery, { allowMixed: true }),
    followActive: t.followActive === true ? true : undefined,
    // Which model this task's runs ask for is caller input, not runtime state.
    // Absent on every pre-existing task, so `computeInputHash` drops both slots
    // and their canonical JSON stays byte-for-byte what it was.
    model: t.model?.trim() || undefined,
    reasoningEffort: t.reasoningEffort,
    // Absent/blank on every pre-existing and ownerless task, so the undefined
    // slot is dropped by computeInputHash and their canonical JSON is
    // byte-for-byte unchanged.
    ownerOpenId: t.ownerOpenId?.trim() || undefined,
    ownerAccess: t.ownerAccess === 'talk' ? 'talk' : undefined,
    // Until-done configuration is caller intent; its runtime state (status,
    // attempts, closing-run bookkeeping) is not. Both are absent on every
    // pre-existing task, so their canonical JSON stays byte-for-byte the same.
    untilDone: t.untilDone
      ? { deadline: t.untilDone.deadline, retryMinutes: t.untilDone.retryMinutes }
      : undefined,
    notify: t.notify?.length ? [...t.notify] : undefined,
  };
}

export interface ScheduleChatTargets {
  chatId: string;
  chatIds?: string[];
}

/** Normalize caller-controlled schedule targets without changing the legacy
 * single-chat storage shape. When `chatIds` is supplied it is authoritative:
 * values are trimmed and deduplicated in order, and its first entry becomes
 * the compatibility `chatId`. `null` explicitly collapses an update to its
 * supplied/fallback `chatId`. */
export function normalizeScheduleChatTargets(input: {
  chatId: string;
  chatIds?: readonly string[] | null;
}): ScheduleChatTargets {
  if (input.chatIds === undefined || input.chatIds === null) {
    if (typeof input.chatId !== 'string' || !input.chatId.trim()) {
      throw new TypeError('chat_id_required');
    }
    return { chatId: input.chatId.trim() };
  }

  if (!Array.isArray(input.chatIds)) throw new TypeError('invalid_chat_ids');
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.chatIds) {
    if (typeof raw !== 'string' || !raw.trim()) throw new TypeError('invalid_chat_ids');
    const chatId = raw.trim();
    if (seen.has(chatId)) continue;
    seen.add(chatId);
    unique.push(chatId);
  }
  if (unique.length === 0) throw new TypeError('chat_id_required');
  return unique.length === 1
    ? { chatId: unique[0] }
    : { chatId: unique[0], chatIds: unique };
}

/** Effective dispatch targets for both legacy/single-chat and multi-chat rows. */
export function effectiveScheduleChatIds(
  task: Pick<ScheduledTask, 'chatId' | 'chatIds'>,
): string[] {
  const targets = normalizeScheduleChatTargets({ chatId: task.chatId, chatIds: task.chatIds });
  return targets.chatIds ? [...targets.chatIds] : [targets.chatId];
}

// ─── Per-bot store scope ─────────────────────────────────────────────────────
//
// Schedules are stored PER BOT inside each bot's BOT_HOME
// (`<botmuxHome>/bots/<appId>/schedules.json`) instead of one shared
// `data/schedules.json`. Why: the bot's own BOT_HOME is already readWrite
// inside the file sandbox while sibling BOT_HOMEs are denied by construction —
// so a sandboxed `botmux schedule add` can take the RMW sibling lock
// (`schedules.json.lock`) on BOTH platforms without any policy special-case,
// and one bot's task prompts/routing are no longer readable by every other
// sandboxed bot (the leak the old shared-file grant had to accept).
//
// Callers bind the store to one bot before use: the daemon binds its own bot
// at startup, the CLI binds the session's bot (or an explicit --lark-app-id).
// Cross-bot reads/writes stay possible for UNsandboxed callers via the
// explicit-appId variants below; inside a sandbox they fail closed (EPERM).

interface FileState {
  tasks: Map<string, ScheduledTask>;
  loaded: boolean;
  version: string;
}

const fileStates = new Map<string, FileState>();
let scopeAppId: string | null = null;

/** Bind the store's default file to one bot. Daemon: own bot at startup.
 *  CLI: the session's bot / explicit --lark-app-id before any store call. */
export function setScheduleScope(appId: string): void {
  scopeAppId = appId;
}

export function getScheduleScope(): string | null {
  return scopeAppId;
}

function requireScope(): string {
  if (!scopeAppId) {
    throw new Error(
      '[schedule-store] no bot scope bound — call setScheduleScope(<larkAppId>) before using the schedule store',
    );
  }
  return scopeAppId;
}

/** The per-bot schedules file: `<botmuxHome>/bots/<appId>/schedules.json`. */
export function scheduleFilePathFor(appId: string): string {
  return join(botHomePath(dirname(config.session.dataDir), appId), 'schedules.json');
}

function getFilePath(appId?: string): string {
  return scheduleFilePathFor(appId ?? requireScope());
}

function stateFor(fp: string): FileState {
  let s = fileStates.get(fp);
  if (!s) {
    s = { tasks: new Map(), loaded: false, version: 'missing' };
    fileStates.set(fp, s);
  }
  return s;
}

export const MAX_SCHEDULES_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_OUTPUT_LOG_BYTES = 1024 * 1024;
export const MAX_OUTPUT_LOGS_PER_TASK = 100;

const READ_CHUNK_BYTES = 64 * 1024;
const UNREADABLE_VERSION = 'unreadable';
const OUTPUT_LOG_TRUNCATION_MARKER = '\n...[truncated]\n';
const OUTPUT_TASK_ID_RE = /^[0-9a-zA-Z_-]{1,64}$/;
const FORBIDDEN_TASK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeStoredTaskKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0 || key === '.') return false;
  if (FORBIDDEN_TASK_KEYS.has(key)) return false;
  if (key.includes('/') || key.includes('\\') || key.includes('..') || key.includes('\0')) {
    return false;
  }
  return true;
}

function assertSafeOutputTaskId(taskId: string): void {
  if (typeof taskId !== 'string' || !OUTPUT_TASK_ID_RE.test(taskId)) {
    throw new TypeError(`[schedule-store] Invalid output task id: ${JSON.stringify(taskId)}`);
  }
}

function getOutputDir(): string {
  return join(config.session.dataDir, 'schedules-output');
}

export function getTaskOutputDir(taskId: string): string {
  assertSafeOutputTaskId(taskId);
  const baseDir = resolve(getOutputDir());
  const targetDir = resolve(baseDir, taskId);
  const rel = relative(baseDir, targetDir);
  if (
    !rel
    || rel === '.'
    || rel === '..'
    || rel.startsWith(`..${sep}`)
    || isAbsolute(rel)
    || rel.includes(sep)
  ) {
    throw new TypeError(`[schedule-store] Output dir escapes base directory: ${JSON.stringify(taskId)}`);
  }
  return targetDir;
}

function formatStatVersion(stat: Stats): string {
  // Atomic rename can replace a file without advancing mtime on coarse
  // filesystems. Include inode/size/ctime so a stale process notices the
  // replacement before serving another read.
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function assertSafeDirectory(dir: string): void {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(dir);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!stat) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = lstatSync(dir);
  }
  if (stat.isSymbolicLink()) {
    const err = new Error(`[schedule-store] Refusing to traverse symlink directory: ${dir}`) as NodeJS.ErrnoException;
    err.code = 'ELOOP';
    throw err;
  }
  if (!stat.isDirectory()) {
    const err = new Error(`[schedule-store] Expected directory path: ${dir}`) as NodeJS.ErrnoException;
    err.code = 'ENOTDIR';
    throw err;
  }
}

function assertSafeExistingDirectory(dir: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const err = new Error(`[schedule-store] Refusing to traverse symlink directory: ${dir}`) as NodeJS.ErrnoException;
    err.code = 'ELOOP';
    throw err;
  }
  if (!stat.isDirectory()) {
    const err = new Error(`[schedule-store] Expected directory path: ${dir}`) as NodeJS.ErrnoException;
    err.code = 'ENOTDIR';
    throw err;
  }
  return true;
}

function assertSafeStoreParent(fp: string, create: boolean): boolean {
  const botDir = dirname(fp);
  const botsDir = dirname(botDir);
  if (create) {
    assertSafeDirectory(botsDir);
    assertSafeDirectory(botDir);
    return true;
  }
  return assertSafeExistingDirectory(botsDir) && assertSafeExistingDirectory(botDir);
}

type BoundRegularFileRead =
  | { missing: true; version: 'missing' }
  | { missing: false; content: string; version: string };

function readRegularFileBoundSync(fp: string, maxBytes: number): BoundRegularFileRead {
  if (!assertSafeStoreParent(fp, false)) {
    return { missing: true, version: 'missing' };
  }
  if (!constants.O_NOFOLLOW) {
    let pre: Stats;
    try {
      pre = lstatSync(fp);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { missing: true, version: 'missing' };
      throw err;
    }
    if (pre.isSymbolicLink()) {
      const err = new Error(`[schedule-store] Refusing to open symlink: ${fp}`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  }
  const openFlags = constants.O_RDONLY
    | (constants.O_NOFOLLOW ?? 0)
    | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(fp, openFlags);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { missing: true, version: 'missing' };
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      const err = new Error(
        `[schedule-store] Refusing to read non-regular schedules file: ${fp}`,
      ) as NodeJS.ErrnoException;
      err.code = stat.isDirectory() ? 'EISDIR' : 'EINVAL';
      throw err;
    }
    if (stat.size > maxBytes) {
      const err = new Error(
        `[schedule-store] Schedules file exceeds ${maxBytes} byte limit (${stat.size} bytes): ${fp}`,
      ) as NodeJS.ErrnoException;
      err.code = 'EFBIG';
      throw err;
    }
    const version = formatStatVersion(stat);
    const chunkSize = Math.max(1, Math.min(READ_CHUNK_BYTES, maxBytes + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const bytesRead = readSync(fd, buf, 0, chunkSize, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        const err = new Error(
          `[schedule-store] Schedules file exceeds ${maxBytes} byte limit: ${fp}`,
        ) as NodeJS.ErrnoException;
        err.code = 'EFBIG';
        throw err;
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return {
      missing: false,
      content: Buffer.concat(chunks, totalBytes).toString('utf-8'),
      version,
    };
  } finally {
    closeSync(fd);
  }
}

function fileVersion(fp: string): string | null {
  if (!assertSafeStoreParent(fp, false)) return 'missing';
  try {
    const stat = lstatSync(fp);
    if (!stat.isFile()) return null;
    return formatStatVersion(stat);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

/**
 * Migrate legacy schedule task (pre-parsed field) to current shape.
 * Legacy tasks had { type, schedule } only — promote schedule+type into parsed.
 */
/**
 * Normalize a persisted deferred-run marker. A malformed value is dropped
 * rather than carried into fire time: it only ever means "waiting for a
 * managed-runtime handoff", so losing it degrades to a normal retry, while
 * keeping a half-parsed identity could make a retry look already dispatched.
 */
export function normalizeDeferredRun(raw: unknown): ScheduledTaskDeferredRun | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.runId !== 'string' || !r.runId) return undefined;
  if (typeof r.since !== 'string' || !r.since) return undefined;
  if (r.reason !== 'traex_runtime') return undefined;
  const targets: Record<string, ScheduleDeferredTargetState> = {};
  if (r.targets && typeof r.targets === 'object' && !Array.isArray(r.targets)) {
    for (const [chatId, state] of Object.entries(r.targets as Record<string, unknown>)) {
      if (!chatId) continue;
      if (state === 'dispatched' || state === 'dispatching' || state === 'ambiguous'
        || state === 'held' || state === 'waiting') {
        targets[chatId] = state;
      } else {
        // A corrupt state must never degrade to a re-dispatchable `waiting`:
        // we cannot prove the target has no worker owner, so fail closed.
        targets[chatId] = 'ambiguous';
      }
    }
  }
  const targetTurnIds: Record<string, string> = {};
  const validTurn = (chatId: string, turnId: unknown): turnId is string =>
    !!targets[chatId] && typeof turnId === 'string' && turnId.startsWith('schedule:');
  if (r.targetTurnIds && typeof r.targetTurnIds === 'object' && !Array.isArray(r.targetTurnIds)) {
    for (const [chatId, turnId] of Object.entries(r.targetTurnIds as Record<string, unknown>)) {
      // Only keep turn ids for targets we also track, and only the exact
      // `schedule:<taskId>:<uuid>` shape the provenance layer accepts.
      if (validTurn(chatId, turnId)) targetTurnIds[chatId] = turnId;
    }
  }
  const heldTargets: Record<string, string> = {};
  if (r.heldTargets && typeof r.heldTargets === 'object' && !Array.isArray(r.heldTargets)) {
    for (const [chatId, turnId] of Object.entries(r.heldTargets as Record<string, unknown>)) {
      if (validTurn(chatId, turnId)) {
        heldTargets[chatId] = turnId;
        // The held turn is authoritative: a retry must reuse it.
        targetTurnIds[chatId] = turnId;
      }
    }
  }
  const acceptedTargets: Record<string, string> = {};
  if (r.acceptedTargets && typeof r.acceptedTargets === 'object' && !Array.isArray(r.acceptedTargets)) {
    for (const [chatId, turnId] of Object.entries(r.acceptedTargets as Record<string, unknown>)) {
      if (validTurn(chatId, turnId)) {
        acceptedTargets[chatId] = turnId;
        targetTurnIds[chatId] = turnId;
      }
    }
  }
  // Legacy rows predate `acceptedTargets`: a PERSISTED `dispatched` target was
  // accepted under the old contract. Fresh in-memory fork-accounting never goes
  // through normalize, so it still requires the worker's acceptance receipt.
  for (const [chatId, state] of Object.entries(targets)) {
    if (state === 'dispatched' && !acceptedTargets[chatId]
      && !heldTargets[chatId] && targetTurnIds[chatId]) {
      acceptedTargets[chatId] = targetTurnIds[chatId];
    }
  }
  const context = normalizeDeferredContext(r.context);
  return {
    runId: r.runId,
    since: r.since,
    reason: 'traex_runtime',
    ...(typeof r.detail === 'string' && r.detail.trim()
      ? { detail: Array.from(r.detail.trim()).slice(0, 500).join('') }
      : {}),
    ...(typeof r.additionalPrompt === 'string' && r.additionalPrompt
      ? { additionalPrompt: r.additionalPrompt.slice(0, 32_000) }
      : {}),
    ...(r.precondition === 'none' || r.precondition === 'disabled' || r.precondition === 'passed'
      ? { precondition: r.precondition }
      : {}),
    ...(typeof r.retryAt === 'string' && Number.isFinite(Date.parse(r.retryAt))
      ? { retryAt: new Date(Date.parse(r.retryAt)).toISOString() }
      : {}),
    targets,
    ...(Object.keys(targetTurnIds).length > 0 ? { targetTurnIds } : {}),
    ...(Object.keys(heldTargets).length > 0 ? { heldTargets } : {}),
    ...(Object.keys(acceptedTargets).length > 0 ? { acceptedTargets } : {}),
    ...(context ? { context } : {}),
  };
}

/** Whitelist the frozen execution inputs. A malformed context is dropped whole
 *  rather than partially applied: a half-restored prompt/identity pair would
 *  make a retry run something nobody accepted. */
export function normalizeDeferredContext(raw: unknown): ScheduledTaskDeferredContext | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.prompt !== 'string') return undefined;
  if (typeof r.workingDir !== 'string' || !r.workingDir) return undefined;
  if (typeof r.chatId !== 'string' || !r.chatId) return undefined;
  const context: ScheduledTaskDeferredContext = {
    prompt: r.prompt,
    workingDir: r.workingDir,
    chatId: r.chatId,
  };
  if (Array.isArray(r.chatIds)) {
    const chatIds = r.chatIds.filter((value): value is string => typeof value === 'string' && !!value);
    if (chatIds.length > 0) context.chatIds = chatIds;
  }
  const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  if (str(r.rootMessageId)) context.rootMessageId = r.rootMessageId;
  if (r.chatType === 'group' || r.chatType === 'p2p' || r.chatType === 'topic_group') context.chatType = r.chatType;
  if (r.scope === 'thread' || r.scope === 'chat') context.scope = r.scope;
  if (r.executionPosition === 'top-level' || r.executionPosition === 'topic'
    || r.executionPosition === 'new-topic' || r.executionPosition === 'task') {
    context.executionPosition = r.executionPosition;
  }
  if (str(r.topicTitle)) context.topicTitle = r.topicTitle;
  if (str(r.larkAppId)) context.larkAppId = r.larkAppId;
  if (str(r.creatorChatId)) context.creatorChatId = r.creatorChatId;
  if (str(r.creatorRootMessageId)) context.creatorRootMessageId = r.creatorRootMessageId;
  if (str(r.creatorLarkAppId)) context.creatorLarkAppId = r.creatorLarkAppId;
  if (str(r.ownerOpenId)) context.ownerOpenId = r.ownerOpenId;
  if (str(r.ownerUnionId)) context.ownerUnionId = r.ownerUnionId;
  const claim = r.runAsClaim as Record<string, unknown> | undefined;
  if (claim && typeof claim === 'object' && !Array.isArray(claim)
    && str(claim.openId) && str(claim.unionId) && str(claim.larkAppId) && str(claim.claimedAt)) {
    context.runAsClaim = {
      openId: claim.openId, unionId: claim.unionId,
      larkAppId: claim.larkAppId, claimedAt: claim.claimedAt,
    };
  }
  if (str(r.model)) context.model = r.model;
  if (r.reasoningEffort === 'low' || r.reasoningEffort === 'medium' || r.reasoningEffort === 'high'
    || r.reasoningEffort === 'xhigh' || r.reasoningEffort === 'max' || r.reasoningEffort === 'ultra') {
    context.reasoningEffort = r.reasoningEffort;
  }
  if (typeof r.silent === 'boolean') context.silent = r.silent;
  if (r.resultDelivery !== undefined) context.resultDelivery = r.resultDelivery as ScheduleResultDelivery;
  if (r.deliver === 'origin' || r.deliver === 'local' || r.deliver === 'new-topic') context.deliver = r.deliver;
  if (typeof r.followActive === 'boolean') context.followActive = r.followActive;
  return context;
}

/** Re-enter the exact accepted run: overlay the frozen inputs onto the claimed
 *  task so human edits made while the run was parked cannot change its prompt,
 *  identity or routing. */
export function applyDeferredRunContext(task: ScheduledTask): ScheduledTask {
  const context = task.deferredRun?.context;
  if (!context) return task;
  const next: ScheduledTask = { ...task };
  const keys: ReadonlyArray<keyof ScheduledTaskDeferredContext> = [
    'prompt', 'workingDir', 'chatId', 'chatIds', 'rootMessageId', 'chatType',
    'scope', 'executionPosition', 'topicTitle', 'larkAppId', 'creatorChatId',
    'creatorRootMessageId', 'creatorLarkAppId', 'ownerOpenId', 'ownerUnionId',
    'runAsClaim', 'model', 'reasoningEffort', 'silent', 'resultDelivery', 'deliver', 'followActive',
  ];
  for (const key of keys) {
    const value = (context as any)[key];
    if (value === undefined) delete (next as any)[key];
    else if (key === 'resultDelivery') {
      // Frozen recipient snapshot must not share nested arrays with the live
      // context or the task's current (possibly edited) route.
      (next as any)[key] = structuredClone(value);
    } else (next as any)[key] = Array.isArray(value) ? [...value] : value;
  }
  return next;
}

/** A parked run may only be settled once every target was dispatched. */
function deferredRunStillOwesTargets(task: ScheduledTask, runId: string | undefined): boolean {
  const deferred = task.deferredRun;
  if (!deferred || runId === undefined || deferred.runId !== runId) return false;
  return Object.values(deferred.targets).some(state => state !== 'dispatched');
}

const DEFERRED_RETRY_MS = 30_000;

function migrate(raw: any, keyId?: string): ScheduledTask | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const resolvedId = keyId ?? (typeof raw.id === 'string' ? raw.id : undefined);
  if (!resolvedId || !isSafeStoredTaskKey(resolvedId)) {
    logger.warn(`[schedule-store] Dropping task with unsafe id: ${JSON.stringify(resolvedId)}`);
    return null;
  }

  let parsed: ParsedSchedule | undefined = raw.parsed;
  if (!parsed) {
    // Legacy format: always treat as cron (old parser only produced cron)
    if (raw.type === 'cron' && raw.schedule) {
      parsed = { kind: 'cron', expr: raw.schedule, display: raw.schedule };
    } else if (raw.schedule) {
      // Best-effort fallback
      parsed = { kind: 'cron', expr: raw.schedule, display: raw.schedule };
    } else {
      logger.warn(`[schedule-store] Dropping un-migratable task ${resolvedId}: missing schedule`);
      return null;
    }
  }

  const executionPosition: ScheduleExecutionPosition | undefined =
    raw.executionPosition === 'top-level' || raw.executionPosition === 'topic' || raw.executionPosition === 'new-topic' || raw.executionPosition === 'task'
      ? raw.executionPosition
      : raw.deliver === 'new-topic'
        ? 'new-topic'
        : undefined;
  let targets: ScheduleChatTargets;
  try {
    targets = normalizeScheduleChatTargets({
      chatId: raw.chatId,
      chatIds: raw.chatIds,
    });
  } catch (error) {
    // `chatIds` is additive metadata. A malformed manually-written value must
    // not make one row empty the entire schedules file; retain the legacy
    // primary target when that field is still usable, or drop only this row.
    try {
      targets = normalizeScheduleChatTargets({ chatId: raw.chatId });
      logger.warn(
        `[schedule-store] Ignoring invalid chatIds for task ${resolvedId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    } catch (fallbackError) {
      logger.warn(
        `[schedule-store] Dropping task ${resolvedId} with invalid chatId: `
        + `${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
      );
      return null;
    }
  }

  return {
    id: resolvedId,
    // Preserve malformed bindings so runtime fails closed instead of dropping the gate.
    calendar: raw.calendar,
    calendarDayType: raw.calendarDayType,
    lastCalendarCheck: raw.lastCalendarCheck,
    manualRunRequested: raw.manualRunRequested === true ? true : undefined,
    preconditionRef: typeof raw.preconditionRef === 'string' && raw.preconditionRef
      ? raw.preconditionRef
      : undefined,
    name: raw.name,
    schedule: raw.schedule,
    parsed,
    prompt: raw.prompt,
    workingDir: raw.workingDir,
    chatId: targets.chatId,
    chatIds: targets.chatIds,
    rootMessageId: raw.rootMessageId,
    scope: raw.scope === 'thread' || raw.scope === 'chat' ? raw.scope : undefined,
    executionPosition,
    topicTitle: typeof raw.topicTitle === 'string' && raw.topicTitle.trim()
      ? Array.from(raw.topicTitle.trim()).slice(0, 200).join('')
      : undefined,
    chatType: raw.chatType,
    larkAppId: raw.larkAppId,
    nativeGroupRevision: typeof raw.larkAppId === 'string' && raw.larkAppId.startsWith('wecom_')
      && typeof raw.nativeGroupRevision === 'string' ? raw.nativeGroupRevision : undefined,
    creatorChatId: raw.creatorChatId,
    creatorRootMessageId: raw.creatorRootMessageId,
    creatorLarkAppId: raw.creatorLarkAppId,
    // Creator identity is rebuilt field-by-field like everything else here, so
    // it has to be listed explicitly: without these two lines `createTask`
    // persists them but every reload (daemon restart, external `schedule add`
    // bumping the file version) drops them, and the task silently degrades to
    // "no creator".
    ownerOpenId: raw.ownerOpenId,
    ownerUnionId: raw.ownerUnionId,
    // Same trap: a talker marker that is not rebuilt here would turn a
    // talk-only creator's task back into an administrator-shaped one on reload.
    ownerAccess: raw.ownerAccess === 'talk' ? 'talk' : undefined,
    // Same trap as the creator pair above: a claim that is not rebuilt here is
    // dropped on the next reload and the task falls back to having no identity.
    runAsClaim: parseScheduleRunAsClaim(raw.runAsClaim),
    enabled: raw.enabled !== false,
    disabledReason: raw.disabledReason === 'once_completed' || raw.disabledReason === 'manual'
      ? raw.disabledReason
      : undefined,
    createdAt: raw.createdAt,
    lastRunAt: raw.lastRunAt,
    nextRunAt: raw.nextRunAt,
    nextRunTimeZone: typeof raw.nextRunTimeZone === 'string' ? raw.nextRunTimeZone : undefined,
    cronFoldClaims: Array.isArray(raw.cronFoldClaims)
      ? raw.cronFoldClaims.filter((claim: any) => typeof claim?.timeZone === 'string' && Number.isFinite(claim.at))
      : undefined,
    lastStatus: raw.lastStatus,
    lastRunId: raw.lastRunId,
    lastError: raw.lastError,
    lastDeliveryError: raw.lastDeliveryError,
    // #2334 shipped the admin-DM watermark top-level; it stays there (written
    // at settlement, not gated on delivery). The old top-level counter is gone
    // from the model — absorbLegacyFailureStats folds it into the ledger.
    failureAlertSent: raw.failureAlertSent === true ? true : undefined,
    repeat: raw.repeat,
    deliver: raw.deliver === 'local' ? 'local' : 'origin',
    silent: raw.silent === true ? true : undefined,
    resultDelivery: raw.resultDelivery,
    followActive: raw.followActive === true ? true : undefined,
    // Rebuilt explicitly like every other field here: omitting them would let
    // `createTask` persist a per-task model and then have the next reload drop
    // it, so the task silently degrades back to the bot's model (the exact way
    // `ownerOpenId` broke once). A hand-edited junk value is dropped rather
    // than carried to fire time, where it could only produce a CLI error.
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
    reasoningEffort: isScheduleReasoningEffort(raw.reasoningEffort) ? raw.reasoningEffort : undefined,
    // Rebuilt explicitly for the same reason as the fields above: a reload must
    // not silently drop the ledger or turn an until-done task into a plain one.
    // absorbLegacyFailureStats also folds #2334's persisted top-level
    // `consecutiveFailures` into the ledger so an upgrade never resets a streak.
    runStats: absorbLegacyFailureStats(raw.runStats, raw.consecutiveFailures),
    untilDone: normalizeUntilDone(raw.untilDone),
    notify: normalizeScheduleNotify(raw.notify),
    // A deferred run survives daemon restarts and external reloads: dropping it
    // would mint a fresh run id and re-dispatch a target that already accepted
    // its turn. normalizeDeferredRun drops malformed rows to a plain retry.
    deferredRun: normalizeDeferredRun(raw.deferredRun),
    // Rebuilt explicitly like the rest: a trigger dropped on reload would turn
    // a message-fired task back into a plain timed one without telling anyone.
    messageTrigger: normalizeMessageTrigger(raw.messageTrigger),
    messageTriggerState: raw.messageTrigger ? normalizeMessageTriggerState(raw.messageTriggerState) : undefined,
  };
}

interface DiskSnapshot {
  map: Map<string, ScheduledTask>;
  migratedCount: number;
  version: string;
  failed: boolean;
}

function readDiskSnapshot(fp: string, strict: boolean): DiskSnapshot {
  const map = new Map<string, ScheduledTask>();
  try {
    const file = readRegularFileBoundSync(fp, MAX_SCHEDULES_FILE_BYTES);
    if (file.missing) {
      return { map, migratedCount: 0, version: 'missing', failed: false };
    }
    const data = JSON.parse(file.content);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('schedules.json root must be an object');
    }
    let migratedCount = 0;
    for (const [id, raw] of Object.entries(data)) {
      if (!isSafeStoredTaskKey(id)) {
        logger.warn(`[schedule-store] Dropping task with unsafe key: ${JSON.stringify(id)}`);
        continue;
      }
      const migrated = migrate(raw, id);
      if (migrated) {
        map.set(id, migrated);
        if (!(raw as any).parsed) migratedCount++;
      }
    }
    return { map, migratedCount, version: file.version, failed: false };
  } catch (err) {
    if (strict) throw err;
    logger.error(`Failed to load schedules: ${err}`);
    return { map: new Map(), migratedCount: 0, version: UNREADABLE_VERSION, failed: true };
  }
}

function serializeTasks(map: ReadonlyMap<string, ScheduledTask>): string {
  const obj: Record<string, ScheduledTask> = Object.create(null);
  for (const [id, task] of map) {
    if (!isSafeStoredTaskKey(id)) continue;
    obj[id] = task;
  }
  return JSON.stringify(obj, null, 2);
}

/** Rewrite the untrusted JSON projection from a host-authoritative task row.
 * This intentionally bypasses create idempotency: the authority store owns the
 * exact runtime state and the projection is merely repaired to match it. */
export function projectAuthoritativeTask(task: ScheduledTask, appId?: string): void {
  mutateTasks(working => {
    working.set(task.id, structuredClone(task));
    return { result: undefined, changed: true };
  }, appId ?? task.larkAppId);
}

/** Remove only the JSON projection. A protected tombstone remains in the
 * authority database, preventing task-id reuse or legacy downgrade. */
export function removeAuthoritativeTaskProjection(id: string, appId?: string): void {
  mutateTasks(working => {
    const changed = working.delete(id);
    return { result: undefined, changed };
  }, appId);
}

export function replaceAuthoritativeProjection(tasks: readonly ScheduledTask[], appId?: string): void {
  mutateTasks(working => {
    working.clear();
    for (const task of tasks) working.set(task.id, structuredClone(task));
    return { result: undefined, changed: true };
  }, appId);
}

// Deliberately inert outside Vitest. This lets the durability regression test
// inject a failure after the temp file is fsynced but before the atomic rename,
// without weakening or monkey-patching Node's filesystem API in production.
let beforeRenameTestHook: (() => void) | undefined;
export function __setScheduleStoreBeforeRenameTestHook(hook?: () => void): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('schedule-store persistence hook is test-only');
  }
  beforeRenameTestHook = hook;
}

/** Test isolation hook: clear in-memory file snapshots and bound scope. */
export function __resetScheduleStoreForTest(): void {
  fileStates.clear();
  scopeAppId = null;
  beforeRenameTestHook = undefined;
  watcherStarted = false;
}

function assertSafeOverwriteTarget(fp: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(fp);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const err = new Error(
      `[schedule-store] Refusing to overwrite symlink schedules file: ${fp}`,
    ) as NodeJS.ErrnoException;
    err.code = 'ELOOP';
    throw err;
  }
  if (stat.isDirectory()) {
    const err = new Error(
      `[schedule-store] Refusing to overwrite directory at schedules path: ${fp}`,
    ) as NodeJS.ErrnoException;
    err.code = 'EISDIR';
    throw err;
  }
  if (!stat.isFile()) {
    const err = new Error(
      `[schedule-store] Refusing to overwrite non-regular schedules path: ${fp}`,
    ) as NodeJS.ErrnoException;
    err.code = 'EINVAL';
    throw err;
  }
}

/**
 * Crash-durable replace. The random O_EXCL temp prevents two writers from
 * sharing a staging file; the caller's schedules.json lock serializes the
 * reload/mutate/commit transaction. The old file remains authoritative until
 * rename, and the parent fsync makes the rename durable before callers see the
 * new in-memory snapshot.
 */
function persistDiskSnapshot(fp: string, map: ReadonlyMap<string, ScheduledTask>): string {
  const parent = dirname(fp);
  assertSafeStoreParent(fp, true);
  assertSafeOverwriteTarget(fp);
  const tmpFp = join(
    parent,
    `.${basename(fp)}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`,
  );
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(
      tmpFp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, serializeTasks(map), 'utf-8');
    fsyncSync(fd);
    const writtenStat = fstatSync(fd);
    closeSync(fd);
    fd = undefined;
    beforeRenameTestHook?.();
    assertSafeOverwriteTarget(fp);
    withManagedDirectories([...map.values()], () => renameSync(tmpFp, fp));
    renamed = true;
    fsyncDirectorySyncPortable(parent);
    try {
      const committedStat = lstatSync(fp);
      if (committedStat.isFile() && committedStat.dev === writtenStat.dev && committedStat.ino === writtenStat.ino) {
        return formatStatVersion(committedStat);
      }
    } catch {
      /* fall back to writtenStat so next read detects any external replacement */
    }
    return formatStatVersion(writtenStat);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (!renamed) {
      try { unlinkSync(tmpFp); } catch { /* absent or already cleaned */ }
    }
  }
}

function installSnapshot(map: Map<string, ScheduledTask>, fp: string, version: string): void {
  const s = stateFor(fp);
  s.tasks = map;
  s.version = version;
  s.loaded = true;
}

interface MutationResult<T> {
  result: T;
  changed: boolean;
}

/**
 * Every schedules.json mutation goes through one cross-process transaction:
 * lock -> force reload -> mutate an isolated map -> durable replace -> publish
 * to memory. A failed write therefore cannot create an in-memory ghost, and a
 * stale daemon/CLI process cannot overwrite another process's newer update.
 */
function mutateTasks<T>(
  mutate: (working: Map<string, ScheduledTask>) => MutationResult<T>,
  appId?: string,
): T {
  const fp = getFilePath(appId);
  assertSafeStoreParent(fp, true);
  return withFileLockSync(fp, () => {
    const snapshot = readDiskSnapshot(fp, true);
    const working = snapshot.map;
    const outcome = mutate(working);
    const nextVersion = outcome.changed
      ? persistDiskSnapshot(fp, working)
      : snapshot.version;
    // Install only after the commit succeeds. No-op/idempotent mutations still
    // refresh a stale process from the authoritative disk snapshot.
    installSnapshot(working, fp, nextVersion);
    return outcome.result;
  });
}

function load(appId?: string): void {
  const fp = getFilePath(appId);
  const state = stateFor(fp);
  const currentVersion = fileVersion(fp);

  // Reload if the file has been atomically replaced externally (e.g. by
  // `botmux schedule add`), if a previous load failed (`unreadable`), or on
  // first load. Never cache-hit when currentVersion is null (non-regular path).
  if (state.loaded && currentVersion !== null && currentVersion === state.version) return;

  let snapshot = readDiskSnapshot(fp, false);

  // Persist legacy normalization under the same mutation lock. Re-read inside
  // the lock so migration cannot overwrite a concurrent modern writer.
  if (!snapshot.failed && snapshot.migratedCount > 0) {
    try {
      snapshot = withFileLockSync(fp, () => {
        const current = readDiskSnapshot(fp, true);
        if (current.migratedCount > 0) {
          const nextVersion = persistDiskSnapshot(fp, current.map);
          return { ...current, version: nextVersion };
        }
        return current;
      });
    } catch (err) {
      // Reading remains backward compatible even if the optional normalization
      // write fails. Future mutations still fail closed on malformed storage.
      logger.error(`[schedule-store] Failed to persist legacy migration: ${err}`);
      // A different process may have committed between our optimistic read and
      // lock acquisition. Never pair that newer file version with the stale
      // pre-lock map, or this process could serve stale data indefinitely.
      snapshot = readDiskSnapshot(fp, false);
    }
  }

  if (!state.loaded) {
    logger.info(
      `Loaded ${snapshot.map.size} scheduled tasks from ${fp}` +
      `${snapshot.migratedCount ? ` (migrated ${snapshot.migratedCount} legacy)` : ''}`,
    );
  } else {
    logger.info(`[schedule-store] Reloaded ${snapshot.map.size} tasks (file changed)`);
  }
  installSnapshot(snapshot.map, fp, snapshot.version);
}

/** Allowed task id alphabet/width. Producers are the 8-hex legacy ids and the
 *  workflow idempotency keys (`wf_`/`wf3_` + truncated sha256 hex, width 50);
 *  task ids are used as schedules.json keys and per-task output-dir segments,
 *  so anything outside [0-9a-z_] (path separators, dots, spaces) is rejected
 *  up front. */
const TASK_ID_RE = /^[0-9a-z_]{1,50}$/;

/** 周期任务连续失败达到此次数后发出一次管理员告警（成功即清零）。
 *  #2334 引入的名字，与 owner 通知（--notify failing）的判定阈值统一为
 *  同一个常量：两套通知共用一段失败串，不允许多两套阈值漂移。保留导出名
 *  作为兼容别名。 */
export const SCHEDULE_FAILURE_ALERT_THRESHOLD = SCHEDULE_FAILING_THRESHOLD;

/**
 * 连续失败计数 / 告警判定的唯一推进规则，schedule-store（JSON legacy 路径）
 * 与 scheduler（authority store 生产路径）共用，避免两份实现漂移。
 * 计数即执行账本 runStats.consecutiveFailures（唯一事实源：成功清零、失败
 * +1，owner 侧 failingNotifiedAt 水印由 recordRunOutcome 一并维护）：
 *  - crossedFailureThreshold 由结算前后的账本推导（after≥阈值 且 before<阈值），
 *    每段失败串恰好越过一次，由调用方据此投递一次管理员告警；
 *  - 管理员侧的顶层 failureAlertSent 水印（落盘即记账）与 owner 侧的
 *    failingNotifiedAt（投递成功才记账）语义不同，由各结算点自行维护，不合并。
 */
export function nextFailureTracking(
  current: ScheduleRunStats | undefined,
  success: boolean,
): { runStats: ScheduleRunStats; consecutiveFailures: number; crossedFailureThreshold: boolean } {
  const runStats = recordRunOutcome(current, success ? 'dispatched' : 'failed');
  const consecutiveFailures = runStats.consecutiveFailures;
  const crossedFailureThreshold = !success
    && consecutiveFailures >= SCHEDULE_FAILURE_ALERT_THRESHOLD
    && (current?.consecutiveFailures ?? 0) < SCHEDULE_FAILURE_ALERT_THRESHOLD;
  return { runStats, consecutiveFailures, crossedFailureThreshold };
}

function assertValidTaskId(id: string): void {
  if (!TASK_ID_RE.test(id)) {
    throw new TypeError(`invalid schedule task id: ${JSON.stringify(id)}`);
  }
}

/**
 * Create a scheduled task — or return the existing one with the same input
 * when called with a workflow-supplied `id` that already exists.
 *
 * Behaviour matrix (events doc v0.1.2 §2.2 Option A):
 *
 *   | scenario                                   | result                       |
 *   |--------------------------------------------|------------------------------|
 *   | no `id`                                    | randomUUID(8) — legacy path  |
 *   | `id` not in store                          | create with the given id     |
 *   | `id` in store + canonical input matches    | return existing (no mutation)|
 *   | `id` in store + canonical input differs    | IdempotencyConflictError     |
 *
 * Use `wf_<hash...>` prefixed ids when called from workflow runtime to
 * avoid collisions with the 8-char randomUUID legacy namespace.
 */
export function createTask(input: {
  id?: string;
  nativeGroupRevision?: string;
  preconditionRef?: string;
  calendar?: string;
  calendarDayType?: import('./work-calendar.js').CalendarDayType;
  name: string;
  schedule: string;
  parsed: ParsedSchedule;
  prompt: string;
  workingDir: string;
  chatId: string;
  chatIds?: readonly string[];
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  executionPosition?: ScheduleExecutionPosition;
  topicTitle?: string;
  chatType?: 'group' | 'p2p' | 'topic_group';
  larkAppId?: string;
  creatorChatId?: string;
  creatorRootMessageId?: string;
  creatorLarkAppId?: string;
  nextRunAt?: string;
  nextRunTimeZone?: string;
  repeat?: { times: number | null; completed: number };
  deliver?: 'origin' | 'local' | 'new-topic';
  silent?: boolean;
  resultDelivery?: ScheduleResultDelivery;
  followActive?: boolean;
  model?: string;
  reasoningEffort?: ScheduleReasoningEffort;
  /** Initial until-done state, already validated by scheduler.addTask. */
  untilDone?: ScheduleUntilDone;
  notify?: ScheduleNotifyEvent[];
  owner: ScheduleOwner;
  /** See ScheduledTask.ownerAccess. Only meaningful with a human owner. */
  ownerAccess?: 'talk';
}, authoritativeCreate?: (task: ScheduledTask) => ScheduledTask): ScheduledTask {
  const { owner, ...fields } = input;
  const params = {
    ...fields,
    resultDelivery: normalizeScheduleResultDelivery(fields.resultDelivery),
    ownerOpenId: owner.kind === 'human' ? owner.openId : undefined,
    ownerUnionId: owner.kind === 'human' ? owner.unionId : undefined,
  };
  const targets = normalizeScheduleChatTargets({ chatId: params.chatId, chatIds: params.chatIds });
  if (params.id) assertValidTaskId(params.id);
  if (authoritativeCreate) {
    // Authority owns idempotency and runtime state. Do not read or write the
    // projection before it accepts this candidate.
    const task: ScheduledTask = {
      ...params,
      chatId: targets.chatId,
      chatIds: targets.chatIds,
      id: params.id ?? randomUUID().substring(0, 8),
      enabled: true,
      createdAt: new Date().toISOString(),
      deliver: params.deliver === 'local' ? 'local' : 'origin',
      silent: params.silent === true ? true : undefined,
      resultDelivery: params.resultDelivery,
      followActive: params.followActive === true ? true : undefined,
      model: params.model?.trim() || undefined,
    };
    return authoritativeCreate(task);
  }
  // Route to the OWNING bot's file: a task explicitly created for another bot
  // (`--lark-app-id` / dashboard admin flows) must land in that bot's store so
  // its daemon (the only one that executes it) can see it. Sandboxed callers
  // can only reach their own BOT_HOME — a cross-bot write fails closed (EPERM).
  return mutateTasks(working => {
    if (params.id) {
      const existing = working.get(params.id);
      if (existing) {
        const existingHash = computeInputHash(canonicalScheduleInput(existing));
        const incomingHash = computeInputHash(canonicalScheduleInput(params));
        if (existingHash === incomingHash) {
          // create-or-return-identical: same id + same canonical input → no-op.
          // Do NOT mutate `enabled`, `nextRunAt`, `lastRunAt` etc — those are
          // runtime state that the caller has no business overwriting via the
          // create path.  Use `updateTask` / `enableTask` for those.
          logger.debug(
            `[schedule-store] createTask: returning existing task ${params.id} (canonical input identical)`,
          );
          return { result: existing, changed: false };
        }
        throw new IdempotencyConflictError({
          taskId: params.id,
          existingInputHash: existingHash,
          incomingInputHash: incomingHash,
        });
      }
      // id given but new task — fall through to create with that id.
    }

    let id = params.id ?? randomUUID().substring(0, 8);
    while (!params.id && working.has(id)) id = randomUUID().substring(0, 8);
    assertValidTaskId(id);
    const task: ScheduledTask = {
      id,
      preconditionRef: params.preconditionRef,
      calendar: params.calendar,
      calendarDayType: params.calendarDayType,
      name: params.name,
      schedule: params.schedule,
      parsed: params.parsed,
      prompt: params.prompt,
      workingDir: params.workingDir,
      chatId: targets.chatId,
      chatIds: targets.chatIds,
      rootMessageId: params.rootMessageId,
      scope: params.scope,
      executionPosition: params.executionPosition,
      topicTitle: params.topicTitle,
      chatType: params.chatType,
      larkAppId: params.larkAppId,
      nativeGroupRevision: params.nativeGroupRevision,
      creatorChatId: params.creatorChatId,
      creatorRootMessageId: params.creatorRootMessageId,
      creatorLarkAppId: params.creatorLarkAppId,
      ownerOpenId: params.ownerOpenId,
      ownerUnionId: params.ownerUnionId,
      ownerAccess: params.ownerAccess,
      enabled: true,
      createdAt: new Date().toISOString(),
      nextRunAt: params.nextRunAt,
      nextRunTimeZone: params.nextRunTimeZone,
      repeat: params.repeat,
      // Legacy `deliver:new-topic` is converted by scheduler.addTask into the
      // explicit executionPosition field before reaching the store.
      deliver: params.deliver === 'local' ? 'local' : 'origin',
      silent: params.silent === true ? true : undefined,
      resultDelivery: params.resultDelivery,
      followActive: params.followActive === true ? true : undefined,
      model: params.model?.trim() || undefined,
      reasoningEffort: params.reasoningEffort,
      untilDone: params.untilDone,
      notify: params.notify,
    };
    working.set(task.id, task);
    return { result: task, changed: true };
  }, params.larkAppId);
}

export function getTask(id: string, appId?: string): ScheduledTask | undefined {
  load(appId);
  return stateFor(getFilePath(appId)).tasks.get(id);
}

export function removeTask(id: string, appId?: string, expectedFingerprint?: string): boolean {
  const existed = mutateTasks(working => {
    const task = working.get(id);
    if (!task) return { result: false, changed: false };
    assertScheduleTaskGeneration(task, expectedFingerprint);
    working.delete(id);
    return { result: true, changed: true };
  }, appId);
  if (existed) logger.info(`[schedule-store] Removed task ${id}`);
  return existed;
}

export function updateTask(
  id: string,
  updates: Partial<Pick<ScheduledTask,
    'calendar' | 'calendarDayType' | 'lastCalendarCheck' | 'manualRunRequested' | 'enabled' | 'disabledReason' | 'lastRunAt' | 'nextRunAt' | 'nextRunTimeZone' | 'cronFoldClaims' | 'lastStatus' | 'lastRunId' | 'lastError' | 'lastDeliveryError' | 'failureAlertSent' | 'repeat' | 'rootMessageId' | 'scope' | 'executionPosition' | 'topicTitle' | 'chatType' | 'deliver' | 'name' | 'prompt' | 'schedule' | 'parsed' | 'silent' | 'workingDir' | 'followActive' | 'preconditionRef' | 'chatId' | 'model' | 'reasoningEffort'
    | 'runStats' | 'untilDone' | 'notify' | 'deferredRun' | 'messageTrigger' | 'messageTriggerState' | 'resultDelivery'
  >> & { chatIds?: readonly string[] | null },
  appId?: string,
  expectedFingerprint?: string,
): boolean {
  return mutateTasks(working => {
    const task = working.get(id);
    if (!task) return { result: false, changed: false };
    // mutateTasks holds the cross-process file lock and has just re-read disk.
    assertScheduleTaskGeneration(task, expectedFingerprint);
    const targetUpdate = updates.chatId !== undefined || updates.chatIds !== undefined;
    const targets = targetUpdate
      ? normalizeScheduleChatTargets({
          chatId: updates.chatId ?? task.chatId,
          // Supplying only chatId preserves the old single-target update
          // meaning and therefore collapses any previous multi-chat list.
          chatIds: updates.chatIds !== undefined ? updates.chatIds : null,
        })
      : undefined;
    const { chatIds: _chatIds, ...ordinaryUpdates } = updates;
    Object.assign(
      task,
      updates.deliver === 'new-topic'
        ? { ...ordinaryUpdates, deliver: 'origin' as const }
        : ordinaryUpdates,
    );
    // Generic enable/disable writes are operator actions. Automatic one-shot
    // completion is written directly by markRun below so the two states remain
    // distinguishable for exact in-flight scheduled-turn authorization.
    if (updates.enabled === true) delete task.disabledReason;
    else if (updates.enabled === false && updates.disabledReason === undefined) {
      task.disabledReason = 'manual';
    }
    if (targets) {
      task.chatId = targets.chatId;
      if (targets.chatIds) task.chatIds = targets.chatIds;
      else delete task.chatIds;
    }
    return { result: true, changed: true };
  }, appId);
}

export type ScheduleRunClaimResult =
  | { ok: true; task: ScheduledTask }
  | { ok: false; error: 'not_found' | 'already_running' | 'disabled' };

/** Atomically claim a task for dispatch. The file lock makes this the single
 * admission point shared by natural ticks and Dashboard run-now requests. */
export function claimRun(
  id: string,
  claim: Pick<ScheduledTask, 'lastRunAt' | 'nextRunAt' | 'lastRunId' | 'nextRunTimeZone' | 'cronFoldClaims' | 'untilDone'>,
  appId?: string,
  options: { allowDisabled?: boolean } = {},
): ScheduleRunClaimResult {
  return mutateTasks<ScheduleRunClaimResult>(working => {
    const task = working.get(id);
    if (!task) return { result: { ok: false, error: 'not_found' } as const, changed: false };
    if (task.lastStatus === 'running') {
      return { result: { ok: false, error: 'already_running' } as const, changed: false };
    }
    const manualRunRequested = task.manualRunRequested;
    if (!task.enabled && !manualRunRequested && !options.allowDisabled) {
      return { result: { ok: false, error: 'disabled' } as const, changed: false };
    }
    delete task.manualRunRequested;
    Object.assign(task, claim, {
      lastStatus: 'running' as const,
      lastError: undefined,
      lastDeliveryError: undefined,
    });
    return { result: { ok: true, task: { ...task, manualRunRequested } } as const, changed: true };
  }, appId);
}

export type ScheduleDeferredClaimResult =
  | { ok: true; task: ScheduledTask }
  | { ok: false; error: 'not_found' | 'already_running' | 'not_deferred' | 'run_mismatch' };

/** Atomically re-claim the SAME parked run for a retry. Unlike claimRun this
 *  never advances nextRunAt: the occurrence was already consumed when the run
 *  was first admitted, and re-arming it would create a second fire. The
 *  persisted runId must match, so a stale retry cannot hijack a newer run. */
export function claimDeferredRun(
  id: string,
  runId: string,
  appId?: string,
): ScheduleDeferredClaimResult {
  return mutateTasks<ScheduleDeferredClaimResult>(working => {
    const task = working.get(id);
    if (!task) return { result: { ok: false, error: 'not_found' } as const, changed: false };
    if (runId !== undefined && task.lastRunId === runId
      && (task.lastStatus === 'ok' || task.lastStatus === 'error' || task.lastStatus === 'skipped')) {
      return { result: { ok: false, error: 'not_deferred' } as const, changed: false };
    }
    if (task.lastStatus === 'running') {
      return { result: { ok: false, error: 'already_running' } as const, changed: false };
    }
    if (!task.deferredRun) {
      return { result: { ok: false, error: 'not_deferred' } as const, changed: false };
    }
    if (task.deferredRun.runId !== runId) {
      return { result: { ok: false, error: 'run_mismatch' } as const, changed: false };
    }
    const manualRunRequested = task.manualRunRequested;
    delete task.manualRunRequested;
    Object.assign(task, {
      lastStatus: 'running' as const,
      lastRunId: runId,
    });
    // Re-enter the exact accepted run: frozen inputs win over edits made while
    // the run was parked.
    const claimed = applyDeferredRunContext(task);
    return { result: { ok: true, task: { ...claimed, manualRunRequested } } as const, changed: true };
  }, appId);
}

/** Atomically make a task due without re-arming one that is already running. */
export function requestRunNow(
  id: string,
  nextRunAt = new Date().toISOString(),
  appId?: string,
  expectedFingerprint?: string,
): { ok: true } | { ok: false; error: 'not_found' | 'already_running' | 'disabled' } {
  return mutateTasks<{ ok: true } | { ok: false; error: 'not_found' | 'already_running' | 'disabled' }>(working => {
    const task = working.get(id);
    if (!task) return { result: { ok: false, error: 'not_found' } as const, changed: false };
    assertScheduleTaskGeneration(task, expectedFingerprint);
    if (task.lastStatus === 'running') {
      return { result: { ok: false, error: 'already_running' } as const, changed: false };
    }
    if (task.enabled === false) {
      return { result: { ok: false, error: 'disabled' } as const, changed: false };
    }
    task.nextRunAt = nextRunAt;
    task.manualRunRequested = true;
    return { result: { ok: true } as const, changed: true };
  }, appId);
}

/** Record a skipped check without consuming a run or disabling a one-shot. */
export function markSkipped(id: string, nextRunAt?: string, runId?: string, options: { operatorCancel?: boolean } = {}): void {
  mutateTasks(working => {
    const task = working.get(id);
    if (!task) return { result: undefined, changed: false };
    if (runId !== undefined && task.lastRunId !== runId) {
      return { result: undefined, changed: false };
    }
    task.lastRunAt = new Date().toISOString();
    task.lastStatus = 'skipped';
    task.lastError = undefined;
    task.lastDeliveryError = undefined;
    // Terminal settlement: the parked run is over, so no retry may revive it.
    delete task.deferredRun;
    task.runStats = recordRunOutcome(task.runStats, 'skipped');
    if (task.parsed.kind === 'once') task.nextRunAt = nextRunAt;
    working.set(id, options.operatorCancel ? releaseUntilDoneFinalRun(task, runId) : settleUntilDoneSkip(task, runId, Date.now()));
    return { result: undefined, changed: true };
  });
}

/**
 * Record a run outcome and auto-manage repeat counter.  If the task has a
 * finite repeat count and we've hit it, the task is removed.
 */
/** `settleParked` is reserved for the scheduler's exact-run terminal exits
 * (timeout / ambiguous / worker exit). It lets that one write clear the parked
 * state and record the outcome together, rather than a failed retry re-parking. */
export function markRun(
  id: string,
  success: boolean,
  error?: string,
  deliveryError?: string,
  runId?: string,
  options: { settleParked?: boolean; retainRepeatTerminal?: boolean } = {},
): { removedAfterTimes?: number; crossedFailureThreshold?: boolean; consecutiveFailures?: number } {
  let crossedFailureThreshold = false;
  let consecutiveFailures = 0;
  const completedRepeat = mutateTasks(working => {
    const task = working.get(id);
    if (!task) return { result: undefined, changed: false };
    if (runId !== undefined && task.lastRunId !== runId) {
      return { result: undefined, changed: false };
    }
    if (runId !== undefined && task.lastRunId === runId
      && (task.lastStatus === 'ok' || task.lastStatus === 'error' || task.lastStatus === 'skipped')) {
      return { result: undefined, changed: false };
    }
    if (!success && !options.settleParked && deferredRunStillOwesTargets(task, runId)) {
      // A failed retry attempt must not settle a run that still owes targets
      // (waiting / dispatching / ambiguous): keep the parked identity, record
      // no outcome and consume no repeat/once.
      task.lastStatus = 'deferred';
      task.lastError = error;
      if (task.deferredRun) task.deferredRun.retryAt = new Date(Date.now() + DEFERRED_RETRY_MS).toISOString();
      working.set(id, task);
      return { result: undefined, changed: true };
    }

    const now = new Date().toISOString();
    task.lastRunAt = now;
    task.lastStatus = success ? 'ok' : 'error';
    task.lastError = success ? undefined : error;
    task.lastDeliveryError = deliveryError;
    // Terminal settlement: a parked run never survives an ok/error outcome.
    delete task.deferredRun;

    // Shared failure counter lives in the ledger (before any early return, so
    // until-done settlements advance it too). Admin watermark: recorded when
    // the row is written, unlike the owner's delivery-confirmed marker.
    const tracking = nextFailureTracking(task.runStats, success);
    task.runStats = tracking.runStats;
    task.failureAlertSent = success
      ? undefined
      : (task.failureAlertSent === true || tracking.crossedFailureThreshold) ? true : undefined;
    crossedFailureThreshold = tracking.crossedFailureThreshold;
    consecutiveFailures = tracking.consecutiveFailures;

    // Until-done tasks are not consumed by a run: they stay until marked done
    // or their deadline's closing run (see schedule-until-done.ts).
    if (task.untilDone) {
      working.set(id, settleUntilDoneRun(task, { success, runId, nowMs: Date.parse(now) }));
      return { result: undefined, changed: true };
    }

    // Advance repeat counter
    if (task.repeat) {
      task.repeat.completed = (task.repeat.completed ?? 0) + 1;
      const times = task.repeat.times;
      if (times !== null && times !== undefined && times > 0 && task.repeat.completed >= times) {
        if (options.retainRepeatTerminal) {
          // Durable coordination needs a restart-recoverable tombstone until the
          // shared settlement is acknowledged. Non-gated legacy keeps deletion.
          task.enabled = false;
          task.disabledReason = 'once_completed';
          task.nextRunAt = undefined;
          working.set(id, task);
          return { result: undefined, changed: true };
        }
        working.delete(id);
        return { result: times, changed: true };
      }
    }

    // One-shot: disable after run. Otherwise next_run was already advanced by scheduler.
    if (task.parsed.kind === 'once') {
      task.enabled = false;
      task.disabledReason = 'once_completed';
      task.nextRunAt = undefined;
    }
    return { result: undefined, changed: true };
  });
  if (completedRepeat !== undefined) {
    logger.info(`[schedule-store] Task ${id} removed after completing ${completedRepeat} runs`);
  }
  return completedRepeat !== undefined
    ? { removedAfterTimes: completedRepeat, crossedFailureThreshold, consecutiveFailures }
    : { crossedFailureThreshold, consecutiveFailures };
}

export function listTasks(appId?: string): ScheduledTask[] {
  load(appId);
  return [...stateFor(getFilePath(appId)).tasks.values()];
}

/** listTasks for a caller that must not mistake an unreadable store for an
 *  empty one (the scoped CLI listing). A store that exists but cannot be read
 *  — a sandbox that withholds it, a corrupt file — throws instead of listing
 *  nothing; a store that has never been written still lists as empty. */
export function listTasksStrict(appId?: string): ScheduledTask[] {
  const fp = getFilePath(appId);
  const snapshot = readDiskSnapshot(fp, true);
  installSnapshot(snapshot.map, fp, snapshot.version);
  return [...snapshot.map.values()];
}

/** Aggregate view across several bots' stores (unsandboxed admin CLI). Bots
 *  whose store cannot be read (sandbox deny / missing BOT_HOME) are skipped —
 *  callers inside a sandbox naturally collapse to their own bot. */
export function listTasksForBots(appIds: readonly string[]): Array<ScheduledTask & { _storeAppId: string }> {
  const out: Array<ScheduledTask & { _storeAppId: string }> = [];
  for (const appId of appIds) {
    try {
      for (const t of listTasks(appId)) out.push({ ...t, _storeAppId: appId });
    } catch { /* unreadable (sandboxed sibling / bad appId) → skip */ }
  }
  return out;
}

/** Bulk-insert raw task entries into one bot's store (startup split
 *  migration). Runs the same in-file legacy normalization as a disk read;
 *  an id already present in the destination wins (the per-bot store is newer
 *  by definition) and the collision is logged. */
export function importTasks(appId: string, entries: ReadonlyArray<[string, unknown]>): void {
  if (entries.length === 0) return;
  mutateTasks(working => {
    let changed = false;
    for (const [id, raw] of entries) {
      if (!isSafeStoredTaskKey(id)) {
        logger.warn(`[schedule-store] import: dropping task with unsafe id ${JSON.stringify(id)}`);
        continue;
      }
      const task = migrate(raw, id);
      if (!task) continue;
      if (working.has(id)) {
        logger.warn(`[schedule-store] import: id ${id} already exists in ${appId}'s store — keeping existing entry`);
        continue;
      }
      working.set(id, task);
      changed = true;
    }
    return { result: undefined, changed };
  }, appId);
}

/** Locate a task id across several bots' stores. First hit wins (ids are
 *  UUID-derived; a cross-store collision is negligible and would only make an
 *  id-addressed command pick the first store). */
export function findTaskAcrossBots(
  id: string,
  appIds: readonly string[],
): { task: ScheduledTask; appId: string } | undefined {
  for (const appId of appIds) {
    try {
      const task = getTask(id, appId);
      if (task) return { task, appId };
    } catch { /* unreadable → skip */ }
  }
  return undefined;
}

function truncateUtf8ToBytes(content: string, maxBytes: number): Buffer {
  const buf = Buffer.from(content, 'utf-8');
  if (buf.byteLength <= maxBytes) return buf;
  const marker = Buffer.from(OUTPUT_LOG_TRUNCATION_MARKER, 'utf-8');
  const budget = Math.max(0, maxBytes - marker.byteLength);
  let cut = budget;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
    cut--;
  }
  return Buffer.concat([buf.subarray(0, cut), marker]);
}

function pruneTaskOutputLogs(dir: string, keepCount: number, protectedName: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const regularLogs: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const fullPath = join(dir, name);
    let stat: Stats;
    try {
      stat = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    regularLogs.push({ name, fullPath, mtimeMs: stat.mtimeMs });
  }
  if (regularLogs.length <= keepCount) return;

  regularLogs.sort((a, b) => {
    if (a.name === protectedName) return -1;
    if (b.name === protectedName) return 1;
    return (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name);
  });

  for (const stale of regularLogs.slice(keepCount)) {
    try {
      const current = lstatSync(stale.fullPath);
      if (!current.isSymbolicLink() && current.isFile()) {
        unlinkSync(stale.fullPath);
      }
    } catch {
      /* best effort */
    }
  }
}

/** Ensure per-task output dir exists and return path to today's run log. */
export function appendOutputLog(taskId: string, content: string): string {
  const dir = getTaskOutputDir(taskId);
  assertSafeDirectory(getOutputDir());
  assertSafeDirectory(dir);
  const payload = truncateUtf8ToBytes(content, MAX_OUTPUT_LOG_BYTES);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const openFlags = constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (constants.O_NOFOLLOW ?? 0);
  const maxAttempts = 8;
  let fp = '';
  let fd: number | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const suffix = randomBytes(4).toString('hex');
    const candidate = join(dir, `${stamp}-${suffix}.md`);
    try {
      fd = openSync(candidate, openFlags, 0o600);
      fp = candidate;
      break;
    } catch (err: any) {
      if (err?.code === 'EEXIST' && attempt + 1 < maxAttempts) continue;
      throw err;
    }
  }
  let written = false;
  try {
    writeFileSync(fd!, payload);
    written = true;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (!written && fp) {
      try { unlinkSync(fp); } catch { /* best effort */ }
    }
  }
  pruneTaskOutputLogs(dir, MAX_OUTPUT_LOGS_PER_TASK, basename(fp));
  return fp;
}

/**
 * Reconcile committed schedules.json changes into dashboard events, including
 * writes made by this daemon. Idempotent — calling twice is a no-op.
 *
 * Keep the publication baseline separate from the business cache: mutations
 * and ordinary reads can refresh that cache before fs.watch runs. Comparing
 * against it would consume changes without notifying dashboard subscribers.
 * Reconcile on the watcher turn so synchronous compound writes/rollbacks have
 * finished; repeated filesystem notifications produce no additional diff.
 */
let watcherStarted = false;
export function startExternalWriteWatcher(): void {
  if (watcherStarted) return;
  watcherStarted = true;

  // Watch this daemon's OWN bot store (the only one it executes/serves). Make
  // sure the BOT_HOME + file exist before we try to watch — fs.watch on a
  // non-existent path throws ENOENT.
  const fp = getFilePath();
  assertSafeStoreParent(fp, true);
  if (!existsSync(fp)) {
    try {
      mutateTasks(working => ({ result: undefined, changed: !existsSync(fp) && working.size === 0 }));
    } catch { /* best effort */ }
  }
  load();
  // Serialized public rows are immutable even if a caller retains a task
  // object, and never retain protected precondition references in events.
  const snapshot = (): Map<string, string> => new Map(
    [...stateFor(fp).tasks].map(([id, { preconditionRef, ...task }]) => [
      id, JSON.stringify({ ...task, hasPrecondition: !!preconditionRef }),
    ]),
  );
  let published = snapshot();
  const announced = new Set(published.keys());

  try {
    // Watch the directory, not the file inode: every commit atomically replaces
    // schedules.json, so a file-level watcher would remain attached to the old
    // inode after the first external write.
    watch(dirname(fp), { persistent: false }, (_eventType, filename) => {
      try {
        if (filename && filename.toString() !== basename(fp)) return;
        if (!existsSync(fp)) return;
        load();
        const current = snapshot();
        const before = published;
        published = current;

        for (const [id, serialized] of current) {
          const previous = before.get(id);
          if (previous === serialized) continue;
          const row = JSON.parse(serialized) as Record<string, unknown>;
          if (!announced.has(id)) {
            dashboardEventBus.publish({ type: 'schedule.created', body: { schedule: row } });
          } else {
            // JSON omits undefined. Explicit nulls clear fields such as an old
            // error or thread bookmark in the dashboard's merge-based cache.
            const patch = { ...row };
            for (const key of Object.keys(JSON.parse(previous ?? '{}'))) {
              if (!(key in row)) patch[key] = null;
            }
            dashboardEventBus.publish({ type: 'schedule.updated', body: { id, patch } });
          }
        }
        for (const id of before.keys()) {
          if (!current.has(id)) {
            dashboardEventBus.publish({ type: 'schedule.deleted', body: { id } });
          }
        }
      } catch (err) {
        logger.debug(`[schedule-store] watch handler error: ${err}`);
      }
    });
    // Dashboard mutations can announce a richer row before fs.watch runs.
    // Reconcile it with an update, not another create that would replace its
    // presentation metadata. Track lifecycle only: a partial eager update
    // must not consume other committed fields still awaiting publication.
    dashboardEventBus.subscribe(event => {
      if (event.type === 'schedule.created' && stateFor(fp).tasks.has(event.body.schedule.id)) {
        announced.add(event.body.schedule.id);
      } else if (event.type === 'schedule.deleted') {
        announced.delete(event.body.id);
      }
    });
    logger.info(`[schedule-store] Watching ${fp} for external writes`);
  } catch (err: any) {
    logger.warn(`[schedule-store] Failed to start file watcher: ${err.message}`);
  }
}

/** Settle a calendar block without counting a model run. Matching claims only.
 *  A calendar `error` counts as a failed ledger run and crosses the same shared
 *  failure counter — it can trigger the admin alert too, same rule as a
 *  dispatch failure. */
export function markCalendarBlocked(
  id: string,
  check: NonNullable<ScheduledTask['lastCalendarCheck']>,
  runId: string,
): { crossedFailureThreshold?: boolean; consecutiveFailures?: number } {
  let crossedFailureThreshold = false;
  let consecutiveFailures = 0;
  mutateTasks(working => {
    const task = working.get(id);
    if (!task || task.lastRunId !== runId) return { result: undefined, changed: false };
    task.lastStatus = check.status === 'error' ? 'error' : 'skipped';
    task.lastCalendarCheck = check;
    task.lastError = check.status === 'error' ? check.reason : undefined;
    task.lastDeliveryError = undefined;
    // Terminal settlement: the parked run is over.
    delete task.deferredRun;
    if (check.status === 'error') {
      const tracking = nextFailureTracking(task.runStats, false);
      task.runStats = tracking.runStats;
      task.failureAlertSent = (task.failureAlertSent === true || tracking.crossedFailureThreshold) ? true : undefined;
      crossedFailureThreshold = tracking.crossedFailureThreshold;
      consecutiveFailures = tracking.consecutiveFailures;
    } else {
      task.runStats = recordRunOutcome(task.runStats, 'skipped');
    }
    return { result: undefined, changed: true };
  });
  return { crossedFailureThreshold, consecutiveFailures };
}
