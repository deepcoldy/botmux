/**
 * Durable store of built-in CronCreate task → Lark topic anchors.
 *
 * The bridge attribution queue (`BridgeTurnQueue`) keeps the
 * scheduledTaskId → reply-anchor map in worker memory. CronCreate tasks are
 * session-scoped and outlive the WORKER: under a persistent (tmux) backend a
 * worker restart only detaches observation — Claude and its scheduled jobs
 * keep running. Without persistence the new worker loses every task's
 * create-time topic, and a later message in a DIFFERENT topic would make the
 * first post-restart fire route into that wrong topic. This file makes the
 * anchors survive that restart, mirroring the pending-turn journal in
 * bridge-turn-journal.ts (atomic tmp+rename, per-session file).
 *
 * A task created from a local-terminal turn (no Lark turn involved) has anchor
 * null: the worker then omits replyTurnId and the daemon uses its default
 * routing. Recording null explicitly (vs. omitting the key) matters — it
 * proves the task WAS observed, so recovery must not borrow a later topic's
 * anchor for it.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { isJsonObject, readJsonFileSoft } from '../utils/json-file.js';

/** CronCreate jobs auto-expire after 7 days; a bounded store also has to
 *  survive pathological create storms. Oldest entries shed first. */
const MAX_ANCHOR_ENTRIES = 64;

export interface ScheduledWaitOriginRecord {
  turnId: string;
  dispatchAttempt?: number;
  /** Strictly true only after `emitTurnTerminal(..., 'scheduled_wait')` succeeded. */
  terminalEmitted: true;
  /** True after `scheduled_task_retired` observed without natural fire, before
   *  `scheduled_wait_cancelled` IPC succeeds and deletes the anchor. */
  pendingCancel?: true;
}

export interface ScheduledTaskAnchorRecord {
  /** Lark turn id whose topic this task reports into; null when created from
   *  a local-terminal turn with no Lark context. */
  anchor: string | null;
  /** Exact originating dispatchAttempt for chained scheduled-wait settlement. */
  dispatchAttempt?: number;
  /** Durable proof that this task's originating IM turn already published its
   *  `scheduled_wait` terminal and has not naturally fired yet. */
  scheduledWaitOrigin?: ScheduledWaitOriginRecord;
  /** Durable natural-fire proof: once `scheduled_turn_start` is observed (or
   *  recovered), this task must never be settled as a cancelled wait. */
  fired?: true;
  createdAtMs: number;
}

interface ScheduledTaskAnchorFile {
  version: 1;
  writerGeneration?: number;
  tasks: Record<string, ScheduledTaskAnchorRecord>;
}

export interface ScheduledTaskAnchorState {
  anchors: Map<string, string | undefined>;
  attempts: Map<string, number | undefined>;
  waitOrigins: Map<string, { turnId: string; dispatchAttempt?: number }>;
  pendingCancels: Map<string, { turnId: string; dispatchAttempt?: number }>;
  firedTaskIds: Set<string>;
}

function validDispatchAttempt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validWriterGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validWaitOrigin(value: unknown): value is ScheduledWaitOriginRecord {
  return isJsonObject(value)
    && typeof value.turnId === 'string' && value.turnId.length > 0
    && value.terminalEmitted === true
    && (value.dispatchAttempt === undefined || validDispatchAttempt(value.dispatchAttempt))
    && (value.pendingCancel === undefined || value.pendingCancel === true);
}

/** 读锚点文件；缺失 / 损坏 / 形状不符 → null。损坏的文件被隔离为 .corrupt-*
 *  （而不是被下一次 upsert 覆盖），见 utils/json-file.ts。 */
function readAnchorFile(path: string): ScheduledTaskAnchorFile | null {
  return readJsonFileSoft<ScheduledTaskAnchorFile | null>(path, {
    fallback: () => null,
    validate: (v): v is ScheduledTaskAnchorFile =>
      isJsonObject(v) && v.version === 1 && typeof v.tasks === 'object' && v.tasks !== null,
    label: 'bridge-scheduled-anchors',
  });
}

function mutateAnchorFile<T>(
  path: string,
  workerGeneration: number | undefined,
  durable: boolean,
  mutate: (tasks: Record<string, ScheduledTaskAnchorRecord>) => { write: boolean; result: T },
): { applied: boolean; result?: T } {
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(path, () => {
    const existing = readAnchorFile(path);
    const existingGen = existing && validWriterGeneration(existing.writerGeneration)
      ? existing.writerGeneration
      : undefined;
    if (validWriterGeneration(workerGeneration)
      && existingGen !== undefined
      && workerGeneration < existingGen) {
      return { applied: false };
    }
    const tasks: Record<string, ScheduledTaskAnchorRecord> = {};
    if (existing) Object.assign(tasks, existing.tasks);
    const { write, result } = mutate(tasks);
    if (!write) return { applied: false, result };
    const entries = Object.entries(tasks)
      .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs);
    const bounded = entries.length > MAX_ANCHOR_ENTRIES
      ? entries.slice(entries.length - MAX_ANCHOR_ENTRIES)
      : entries;
    const nextGen = validWriterGeneration(workerGeneration)
      ? Math.max(existingGen ?? 0, workerGeneration)
      : existingGen;
    const payload: ScheduledTaskAnchorFile = {
      version: 1,
      ...(nextGen !== undefined ? { writerGeneration: nextGen } : {}),
      tasks: Object.fromEntries(bounded),
    };
    atomicWriteFileSync(path, `${JSON.stringify(payload)}\n`, {
      mode: 0o600,
      followTargetSymlink: false,
      ...(durable ? { durable: true } : {}),
    });
    return { applied: true, result };
  });
}

export function readScheduledTaskAnchorState(path: string): ScheduledTaskAnchorState {
  const parsed = readAnchorFile(path);
  const anchors = new Map<string, string | undefined>();
  const attempts = new Map<string, number | undefined>();
  const waitOrigins = new Map<string, { turnId: string; dispatchAttempt?: number }>();
  const pendingCancels = new Map<string, { turnId: string; dispatchAttempt?: number }>();
  const firedTaskIds = new Set<string>();
  if (!parsed) return { anchors, attempts, waitOrigins, pendingCancels, firedTaskIds };
  for (const [taskId, rec] of Object.entries(parsed.tasks)) {
    if (!taskId || !rec || typeof rec !== 'object') continue;
    if (rec.anchor !== null && typeof rec.anchor !== 'string') continue;
    anchors.set(taskId, rec.anchor ?? undefined);
    if (validDispatchAttempt(rec.dispatchAttempt)) {
      attempts.set(taskId, rec.dispatchAttempt);
    }
    if (rec.fired === true) {
      firedTaskIds.add(taskId);
      continue;
    }
    if (validWaitOrigin(rec.scheduledWaitOrigin)) {
      const origin = {
        turnId: rec.scheduledWaitOrigin.turnId,
        ...(rec.scheduledWaitOrigin.dispatchAttempt !== undefined
          ? { dispatchAttempt: rec.scheduledWaitOrigin.dispatchAttempt }
          : {}),
      };
      if (rec.scheduledWaitOrigin.pendingCancel === true) {
        pendingCancels.set(taskId, origin);
      } else {
        waitOrigins.set(taskId, origin);
      }
    }
  }
  return { anchors, attempts, waitOrigins, pendingCancels, firedTaskIds };
}

export function readScheduledTaskAnchors(path: string): Map<string, string | undefined> {
  return readScheduledTaskAnchorState(path).anchors;
}

export function readScheduledTaskAnchorAttempts(path: string): Map<string, number | undefined> {
  return readScheduledTaskAnchorState(path).attempts;
}

/** Persist (or overwrite) one task's anchor. Read-modify-write keeps the
 *  store self-contained so the worker doesn't have to mirror it in memory. */
export function upsertScheduledTaskAnchor(
  path: string,
  taskId: string,
  anchor: string | undefined,
  nowMs: number = Date.now(),
  dispatchAttempt?: number,
  workerGeneration?: number,
): void {
  mutateAnchorFile(path, workerGeneration, false, tasks => {
    const prev = tasks[taskId];
    const nextAnchor = anchor ?? null;
    const sameAnchor = prev !== undefined && prev.anchor === nextAnchor
      && prev.dispatchAttempt === (validDispatchAttempt(dispatchAttempt) ? dispatchAttempt : undefined);
    tasks[taskId] = {
      anchor: nextAnchor,
      ...(validDispatchAttempt(dispatchAttempt) ? { dispatchAttempt } : {}),
      ...(sameAnchor && prev?.fired === true ? { fired: true } : {}),
      ...(sameAnchor && !prev?.fired && validWaitOrigin(prev?.scheduledWaitOrigin)
        ? { scheduledWaitOrigin: prev.scheduledWaitOrigin }
        : {}),
      createdAtMs: nowMs,
    };
    return { write: true, result: undefined };
  });
}

/** Durably record that `taskId`'s originating IM turn has already published
 *  its `scheduled_wait` terminal. Refuses if the task already fired naturally
 *  or if a newer worker generation owns the store. */
export function markScheduledTaskWaitOriginEmitted(
  path: string,
  taskId: string,
  origin: { turnId: string; dispatchAttempt?: number },
  nowMs: number = Date.now(),
  workerGeneration?: number,
): boolean {
  if (!taskId || !origin.turnId) return false;
  return mutateAnchorFile(path, workerGeneration, true, tasks => {
    const prev = tasks[taskId];
    if (prev?.fired === true) return { write: false, result: false };
    const attempt = validDispatchAttempt(origin.dispatchAttempt) ? origin.dispatchAttempt : undefined;
    const existingPendingCancel = validWaitOrigin(prev?.scheduledWaitOrigin)
      && prev.scheduledWaitOrigin.pendingCancel === true
      && prev.scheduledWaitOrigin.turnId === origin.turnId
      && prev.scheduledWaitOrigin.dispatchAttempt === attempt;
    tasks[taskId] = {
      anchor: prev?.anchor ?? origin.turnId,
      ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
      scheduledWaitOrigin: {
        turnId: origin.turnId,
        ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
        terminalEmitted: true,
        ...(existingPendingCancel ? { pendingCancel: true } : {}),
      },
      createdAtMs: prev?.createdAtMs ?? nowMs,
    };
    return { write: true, result: true };
  }).result === true;
}

/** Durably record that `taskId` has naturally fired (`scheduled_turn_start`),
 *  revoking any pending `scheduledWaitOrigin` so a later retirement after a
 *  crash/restart can never misclassify a natural wakeup as cancellation. */
export function markScheduledTaskFired(
  path: string,
  taskId: string,
  nowMs: number = Date.now(),
  workerGeneration?: number,
): boolean {
  if (!taskId) return false;
  return mutateAnchorFile(path, workerGeneration, true, tasks => {
    const prev = tasks[taskId];
    if (prev?.fired === true && prev.scheduledWaitOrigin === undefined) {
      return { write: false, result: true };
    }
    tasks[taskId] = {
      anchor: prev?.anchor ?? null,
      ...(prev && validDispatchAttempt(prev.dispatchAttempt) ? { dispatchAttempt: prev.dispatchAttempt } : {}),
      fired: true,
      createdAtMs: prev?.createdAtMs ?? nowMs,
    };
    return { write: true, result: true };
  }).applied;
}

/** Durably record that `taskId` retired without a natural fire and still needs
 *  its `scheduled_wait_cancelled` IPC sent. Refuses if the task already fired
 *  or has no durable wait-origin proof. */
export function markScheduledTaskPendingCancel(
  path: string,
  taskId: string,
  origin: { turnId: string; dispatchAttempt?: number },
  nowMs: number = Date.now(),
  workerGeneration?: number,
): boolean {
  if (!taskId || !origin.turnId) return false;
  return mutateAnchorFile(path, workerGeneration, true, tasks => {
    const prev = tasks[taskId];
    if (prev?.fired === true) return { write: false, result: false };
    const attempt = validDispatchAttempt(origin.dispatchAttempt) ? origin.dispatchAttempt : undefined;
    tasks[taskId] = {
      anchor: prev?.anchor ?? origin.turnId,
      ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
      scheduledWaitOrigin: {
        turnId: origin.turnId,
        ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
        terminalEmitted: true,
        pendingCancel: true,
      },
      createdAtMs: prev?.createdAtMs ?? nowMs,
    };
    return { write: true, result: true };
  }).result === true;
}

/** Remove a retired/killed scheduled task's anchor from the durable store.
 *  No-op when the file or key does not exist. */
export function deleteScheduledTaskAnchor(
  path: string,
  taskId: string,
  workerGeneration?: number,
  expected?: { turnId: string; dispatchAttempt?: number },
): void {
  mutateAnchorFile(path, workerGeneration, false, tasks => {
    const current = tasks[taskId];
    if (!current) return { write: false, result: undefined };
    // Check and delete under the same lock. A newer writer must not slip a
    // rebound identity between our precheck and the destructive operation.
    if (expected && (current.anchor !== expected.turnId
      || current.dispatchAttempt !== (validDispatchAttempt(expected.dispatchAttempt) ? expected.dispatchAttempt : undefined))) {
      return { write: false, result: undefined };
    }
    delete tasks[taskId];
    return { write: true, result: undefined };
  });
}
