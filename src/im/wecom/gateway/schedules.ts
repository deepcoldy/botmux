/**
 * One managed gateway process owns one bot's scheduler, under the gateway's
 * existing instance lock. The managed core is only the executor. In particular
 * its bot id, JSON files and Lark scheduler cannot authorize these deliveries.
 */
import { createHash } from 'node:crypto';
import * as scheduler from '../../../core/scheduler.js';
import { ScheduleAuthorityStore } from '../../../services/schedule-authority-store.js';
import {
  appendScheduleRunLog, findScheduleRunTrigger, queryScheduleRunLogs, type ScheduleRunLogEntry,
} from '../../../services/schedule-run-log-store.js';
import { setScheduleScope } from '../../../services/schedule-store.js';
import type { ScheduledTask } from '../../../types.js';
import { scheduleTimeZone } from '../../../utils/timezone.js';
import {
  isWecomScheduleRequest,
  wecomScheduleConnectionId,
  type WecomScheduleRequest,
  type WecomScheduleResult,
  type WecomScheduleTask,
} from '../contract/gateway-control.js';
import type { WecomBridge } from './bridge.js';

const unavailable = { ok: false, error: 'wecom_schedule_unavailable' } as const;
const invalid = { ok: false, error: 'wecom_schedule_invalid_request' } as const;
const invalidTime = { ok: false, error: 'wecom_schedule_invalid_time' } as const;
const missing = { ok: false, error: 'wecom_schedule_not_found' } as const;
const noGroup = { ok: false, error: 'wecom_schedule_group_unavailable' } as const;
const running = { ok: false, error: 'wecom_schedule_already_running' } as const;
const stale = { ok: false, error: 'wecom_schedule_stale' } as const;
const uncertain = 'wecom_schedule_delivery_uncertain';
// The native scheduler owns one set of process-wide callbacks and storage.
// A second connection must never replace the first one's running callbacks.
let active = false;

/** Editing replaces the whole definition. Ignore runtime changes such as
 * ticks and pauses. A revocation invalidates an open editor even when the
 * same group is granted again before that editor saves. */
function definitionRevision(task: ScheduledTask, liveGrant: string | undefined): string {
  return createHash('sha256').update(JSON.stringify([
    task.larkAppId, task.id, task.name, task.prompt, task.schedule, task.chatId, task.nativeGroupRevision, liveGrant,
  ])).digest('hex');
}

function publicTask(task: ScheduledTask, liveGrant: string | undefined): WecomScheduleTask {
  const { id, name, prompt, schedule, parsed, enabled, chatId, createdAt, nextRunAt,
    lastStatus, lastRunAt, lastError, disabledReason, runStats } = task;
  return { id, name, prompt, schedule, parsed, enabled, chatId, createdAt,
    revision: definitionRevision(task, liveGrant), lastRunId: task.lastRunId,
    onceFinished: parsed.kind === 'once' && !nextRunAt,
    nextRunAt: enabled ? nextRunAt : undefined, lastStatus, lastRunAt, lastError, disabledReason, runStats };
}

function validTime(schedule: string): boolean {
  // Native cron and relative expressions use the scheduler's effective zone.
  // An absolute date without an offset would otherwise use the host's zone.
  if (/^\d{4}-\d\d-\d\d/.test(schedule) && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(schedule)) return false;
  try {
    const parsed = scheduler.parseSchedule(schedule);
    const next = scheduler.computeNextRun(parsed);
    return !!next && Date.parse(next) > Date.now();
  } catch {
    return false;
  }
}

function logEntry(id: string, context: scheduler.ScheduleExecutionContext, error?: string): ScheduleRunLogEntry {
  return {
    id: context.runId, taskId: id, trigger: context.trigger, startedAt: context.startedAt,
    finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - Date.parse(context.startedAt)),
    outcome: error ? 'error' : 'model_dispatched', precondition: 'none', additionalPrompt: false,
    errorCode: error, error,
  };
}

function writeLog(scope: string, entry: ScheduleRunLogEntry, retry = false): boolean {
  try {
    if (retry && findScheduleRunTrigger(entry.taskId, entry.id, scope)) return true;
    appendScheduleRunLog(entry, scope);
    return true;
  } catch {
    // A history I/O failure after an ACK is never a reason to retry a send.
    console.error('[wecom] 无法写入定时任务执行记录');
    return false;
  }
}

function interruptedRun(scope: string, task: ScheduledTask) {
  const { id, lastRunId, lastRunAt } = task;
  if (lastRunId && lastRunAt) {
    try {
      const [entry] = queryScheduleRunLogs(id, { limit: 1 }, scope).logs;
      if (entry?.id === lastRunId) {
        if (entry.outcome === 'model_dispatched') return { success: true } as const;
        return { success: false, error: entry.errorCode ?? uncertain } as const;
      }
      writeLog(scope, logEntry(id, {
        runId: lastRunId, startedAt: lastRunAt, trigger: task.nativeRunTrigger ?? 'scheduler',
      }, uncertain));
    } catch { /* No trustworthy confirmation for this exact run. */ }
  }
  return { success: false, error: uncertain } as const;
}

export function startWecomSchedules(bridge: WecomBridge, botRoot: string, connected: () => boolean) {
  const { connectionId, coreIdentity, botId } = bridge.options;
  if (active || !connectionId || !coreIdentity) throw new Error(unavailable.error);
  // The scheduler's historical larkAppId field is the storage partition key.
  // Never alias a Lark app, another connection, or the managed core's own scope.
  const scope = 'wecom_' + wecomScheduleConnectionId(connectionId, botId, coreIdentity);
  const authority = ScheduleAuthorityStore.open(botRoot);
  const stopSignal = new AbortController();
  // null until the outcome is known. Keep a failed write only until cleanup
  // finishes or the gateway stops, whichever comes first.
  const executing = new Map<string, ScheduleRunLogEntry | null>();
  const usable = () => !stopSignal.signal.aborted && !bridge.halted && !bridge.poisoned && connected();

  function finishLog(runId: string): void {
    const pending = executing.get(runId);
    executing.delete(runId);
    if (pending) writeLog(scope, pending, true);
  }

  async function execute(task: ScheduledTask, context: scheduler.ScheduleExecutionContext): Promise<void> {
    const { id, chatId, nativeGroupRevision: revision } = task;
    const ownsClaim = () => {
      if (stopSignal.signal.aborted || task.larkAppId !== scope) return;
      const live = scheduler.getRuntimeTask(id, scope);
      return live?.lastStatus === 'running' && live.lastRunId === context.runId ? live : undefined;
    };
    const stillCurrent = () => {
      const live = ownsClaim();
      return usable() && !!live && live.chatId === chatId && live.nativeGroupRevision === revision
        && (live.enabled || live.manualRunAuthorization?.runId === context.runId);
    };
    // Preserve the last ACK or known failure even if interrupt/close hangs.
    // Deletion retires this run so a late ACK cannot resurrect its history.
    const record = (error?: string) => {
      if (executing.get(context.runId) !== null || stopSignal.signal.aborted) return;
      const entry = logEntry(id, context, error);
      if (writeLog(scope, entry)) executing.delete(context.runId);
      else executing.set(context.runId, entry);
    };
    try {
      if (!ownsClaim()) throw new Error('wecom_schedule_cancelled');
      executing.set(context.runId, null);
      if (!revision || task.chatType !== 'group' || !usable()) throw new Error(unavailable.error);
      await bridge.executeSchedule({
        chatId, revision, prompt: task.prompt, runId: context.runId, stillCurrent, signal: stopSignal.signal,
        onOutcome: record,
      });
    } catch (cause) {
      const error = cause instanceof Error && /^wecom_schedule_[a-z_]+$/.test(cause.message)
        ? cause.message : 'wecom_schedule_execution_failed';
      record(error);
      throw new Error(error);
    } finally {
      finishLog(context.runId);
    }
  }

  function request(input: WecomScheduleRequest): WecomScheduleResult {
    if (!usable()) return unavailable;
    if (!isWecomScheduleRequest(input)) return invalid;
    const { action, id } = input;
    const targets = bridge.scheduleGroups();
    const grants = new Map(targets.map(group => [group.chatId, group.revision]));
    const snapshot = (task: ScheduledTask) => publicTask(task, grants.get(task.chatId));
    if (action === 'list') {
      const groups = targets.map(({ chatId, name }) => ({ chatId, name }));
      return { ok: true, tasks: authority.listTasks(scope).map(snapshot), groups, timeZone: scheduleTimeZone() };
    }
    const task = id && scheduler.getRuntimeTask(id, scope);
    if (action !== 'create' && !task) return missing;
    // The gateway is the sole writer for its scope. Keep the live checks
    // and the corresponding update or claim synchronous, with no await.
    if (task && (action === 'update' || action === 'run')
      && input.expectedRevision !== definitionRevision(task, grants.get(task.chatId))) return stale;
    if (action === 'create' || action === 'update') {
      if (task && task.lastStatus === 'running') return running;
      const name = input.name?.trim();
      const prompt = input.prompt?.trim();
      const schedule = input.schedule?.trim();
      if (!name || name.length > 100 || /[\x00-\x1f]/.test(name) || !prompt || prompt.length > 8000
        || prompt.includes('\0') || !schedule || schedule.length > 128 || !input.chatId) return invalid;
      const grant = grants.get(input.chatId);
      if (!grant) return noGroup;
      const fields = { name, prompt, schedule, chatId: input.chatId };
      const binding = { nativeGroupRevision: grant };
      if (!task) {
        // One draft maps to one SQLite primary key in this connection. A
        // retry finds the actual row, including its original relative time.
        // Never resurrect a tombstone or overwrite an intervening edit.
        if (!input.createRequestId) return invalid;
        const taskId = 'wc_' + createHash('sha256').update(JSON.stringify([scope, input.createRequestId]))
          .digest('hex').slice(0, 32);
        const existing = authority.getRecord(scope, taskId);
        if (existing) {
          const prior = existing.task;
          if (existing.kind !== 'direct' || existing.state === 'revoked' || prior.nativeGroupRevision !== grant
            || prior.chatId !== fields.chatId || prior.name !== name || prior.prompt !== prompt || prior.schedule !== schedule) {
            return stale;
          }
          return { ok: true, task: snapshot(prior) };
        }
        if (!validTime(schedule)) return invalidTime;
        const workingDir = bridge.policy().workingDirectory;
        if (!workingDir) return unavailable;
        const created = scheduler.addTask({
          ...fields, id: taskId, workingDir,
          larkAppId: scope, chatType: 'group', owner: { kind: 'ownerless' },
        }, binding);
        return { ok: true, task: snapshot(created) };
      }
      if (schedule !== task.schedule && !validTime(schedule)) return invalidTime;
      if (!scheduler.updateTask(task.id, fields, binding).ok) return invalidTime;
    } else {
      if (!task) return missing;
      if (action === 'logs') {
        const { logs, total, hasMore } = queryScheduleRunLogs(task.id, input, scope);
        return { ok: true, logs, total, hasMore };
      }
      if (action === 'delete') {
        if (!scheduler.removeTaskForDashboard(task.id).ok) return missing;
        if (task.lastRunId) executing.delete(task.lastRunId);
        return { ok: true };
      }
      if (action === 'pause') {
        scheduler.setEnabled(task.id, false);
      } else {
        if (task.lastStatus === 'running') return running;
        if (!task.nativeGroupRevision || grants.get(task.chatId) !== task.nativeGroupRevision) return noGroup;
        // A manual run consumes a one-shot too, even if the task was paused.
        if (task.parsed.kind === 'once' && (!task.nextRunAt || Date.parse(task.nextRunAt) <= Date.now())) return invalidTime;
        if (action === 'run') {
          // A stale tab may not yet know that the last send lost its ACK.
          // A confirmation cannot be reused after a later run has settled.
          if (task.lastError === uncertain) {
            if (!task.lastRunId || input.confirmRunId !== task.lastRunId) return { ok: false, error: uncertain };
          } else if (input.confirmRunId !== undefined) return stale;
        }
        const result = action === 'run' ? scheduler.runNow(task.id) : scheduler.setEnabled(task.id, true);
        if (!result.ok) return unavailable;
      }
    }
    const current = id && scheduler.getRuntimeTask(id, scope);
    return current ? { ok: true, task: snapshot(current) } : missing;
  }

  function stop(): void {
    if (stopSignal.signal.aborted) return;
    for (const runId of executing.keys()) finishLog(runId);
    stopSignal.abort();
    scheduler.stopScheduler();
    scheduler.setScheduleAuthorityUnavailable(unavailable.error);
    active = false;
    authority.close();
  }

  try {
    active = true;
    // No legacy gateway schedule store exists. In particular never import a
    // CLI-writable JSON projection as runnable authority on first boot.
    authority.initializeApp(scope, []);
    setScheduleScope(scope);
    scheduler.setOwnerFilter(scope, false);
    scheduler.setScheduleAuthorityStore(authority);
    scheduler.setExecuteCallback(execute);
    scheduler.startScheduler({ interruptedRun: task => interruptedRun(scope, task) });
    return { request, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
