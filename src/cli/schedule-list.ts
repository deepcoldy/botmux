import type { ScheduledTask } from '../types.js';

export type ScheduleListTask = ScheduledTask & { _storeAppId?: string };

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function time(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function choice<T extends string>(value: unknown, values: readonly T[]): T | null {
  return values.includes(value as T) ? value as T : null;
}

/** Explicit metadata projection: never serialize task bodies, routing or errors. */
export function scheduleListJson(
  tasks: readonly ScheduleListTask[],
  timezone: string,
  fallbackAppId?: string,
) {
  return {
    schemaVersion: 1,
    status: 'ok' as const,
    timezone,
    tasks: tasks.map(task => ({
      id: task.id,
      larkAppId: task.larkAppId ?? task._storeAppId ?? fallbackAppId ?? null,
      enabled: task.enabled === true,
      silent: task.silent === true,
      scheduleKind: choice(task.parsed?.kind, ['cron', 'interval', 'once']) ?? 'unknown',
      createdAt: time(task.createdAt),
      nextRunAt: time(task.nextRunAt),
      lastRunAt: time(task.lastRunAt),
      lastStatus: choice(task.lastStatus, ['ok', 'error', 'running', 'skipped', 'deferred']),
      disabledReason: choice(task.disabledReason, ['manual', 'once_completed']),
      repeat: task.repeat ? { times: count(task.repeat.times), completed: count(task.repeat.completed) } : null,
      runStats: task.runStats ? {
        dispatched: count(task.runStats.dispatched),
        skipped: count(task.runStats.skipped),
        failed: count(task.runStats.failed),
        missed: count(task.runStats.missed),
        consecutiveFailures: count(task.runStats.consecutiveFailures),
      } : null,
      untilDone: task.untilDone ? {
        status: choice(task.untilDone.status, ['open', 'done', 'expired']),
        deadline: time(task.untilDone.deadline),
        attempts: count(task.untilDone.attempts),
      } : null,
      deferred: !!task.deferredRun,
      messageTriggered: !!task.messageTrigger,
    })),
  };
}

/** Keep parser messages and filesystem paths out of machine-readable errors. */
export function scheduleListErrorJson(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return {
    schemaVersion: 1,
    status: 'error' as const,
    error: 'schedule_store_unreadable',
    code: choice(code, ['EACCES', 'EPERM', 'ENOENT', 'EIO']) ?? 'unknown',
  };
}
