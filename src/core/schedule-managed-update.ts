import { updateTaskWithOptionalPrecondition } from './schedule-precondition-config.js';
import { previewTaskCalendar } from '../services/work-calendar.js';
import { logger } from '../utils/logger.js';
import type { CalendarDayType } from '../services/work-calendar.js';
import type { ScheduledTask, ScheduleMessageTrigger } from '../types.js';
import { getRuntimeTask, parseSchedule, setMessageTrigger } from './scheduler.js';
import {
  messageTriggerLifecycleConflict,
  readMessageTriggerInput,
  resolveMessageTriggerForTask,
  type MessageTriggerInput,
} from './schedule-message-trigger.js';

/** Fields `botmux schedule update` may change through the daemon's managed
 *  mutation route. Everything else on the task (id, position, creator,
 *  run history, precondition) is left exactly as it is. */
export interface ManagedScheduleUpdate {
  prompt?: string;
  schedule?: string;
  calendar?: string | null;
  calendarDayType?: CalendarDayType;
  silent?: boolean;
  /** Set (object) or clear (null) the message trigger. */
  messageTrigger?: MessageTriggerInput | null;
}

/** What the CLI prints after a successful update. */
export interface ManagedScheduleUpdateReceipt {
  schedule: string;
  display?: string;
  nextRunAt: string | null;
  enabled: boolean;
  disabledReason?: ScheduledTask['disabledReason'];
  calendar?: string;
  nextEligibleRunAt?: string | null;
  silent: boolean;
  /** Always present from a daemon that understands message triggers; `null`
   *  = none. Its absence tells the CLI the daemon predates the feature. */
  messageTrigger: ScheduleMessageTrigger | null;
}

/** The longest schedule expression accepted from the managed route; the CLI
 *  sends what the user typed, which is a handful of characters in practice. */
const MAX_SCHEDULE_CHARS = 256;

/** Validate the wire body of a managed `update` before any authority write. */
export function readManagedScheduleUpdate(
  body: Record<string, unknown>,
): { ok: true; updates: ManagedScheduleUpdate } | { ok: false; error: string } {
  const hasPrompt = typeof body.prompt === 'string' && body.prompt.trim().length > 0;
  const hasSchedule = typeof body.schedule === 'string' && body.schedule.trim().length > 0;
  const hasCalendar = body.calendar !== undefined || body.calendarDayType !== undefined;
  const hasSilent = body.silent !== undefined;
  if (body.prompt !== undefined && !hasPrompt) return { ok: false, error: 'invalid_schedule_prompt' };
  if (body.schedule !== undefined
    && (!hasSchedule || Array.from(body.schedule as string).length > MAX_SCHEDULE_CHARS)) {
    return { ok: false, error: 'invalid_schedule_expression' };
  }
  const hasMessageTrigger = body.messageTrigger !== undefined;
  let messageTrigger: MessageTriggerInput | null | undefined;
  if (hasMessageTrigger && body.messageTrigger !== null) {
    const parsed = readMessageTriggerInput(body.messageTrigger);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    messageTrigger = parsed.input;
  } else if (hasMessageTrigger) {
    messageTrigger = null;
  }
  if (!hasPrompt && !hasSchedule && !hasCalendar && !hasSilent && !hasMessageTrigger) {
    return { ok: false, error: 'invalid_schedule_update' };
  }
  if (body.calendar !== undefined && body.calendar !== null && typeof body.calendar !== 'string') {
    return { ok: false, error: 'invalid_schedule_calendar' };
  }
  if (body.calendarDayType !== undefined
    && body.calendarDayType !== 'workday' && body.calendarDayType !== 'restday') {
    return { ok: false, error: 'invalid_schedule_calendar_day_type' };
  }
  // A non-boolean here would flip a task's quiet mode by accident; refuse it.
  if (hasSilent && typeof body.silent !== 'boolean') {
    return { ok: false, error: 'invalid_schedule_silent' };
  }
  return {
    ok: true,
    updates: {
      ...(hasPrompt ? { prompt: body.prompt as string } : {}),
      ...(hasSchedule ? { schedule: (body.schedule as string).trim() } : {}),
      ...(body.calendar !== undefined ? { calendar: body.calendar as string | null } : {}),
      ...(body.calendarDayType !== undefined ? { calendarDayType: body.calendarDayType as CalendarDayType } : {}),
      ...(hasSilent ? { silent: body.silent as boolean } : {}),
      ...(messageTrigger !== undefined ? { messageTrigger } : {}),
    },
  };
}

function receiptFor(task: ScheduledTask, appId: string): ManagedScheduleUpdateReceipt {
  const calendar = task.calendar !== undefined ? previewTaskCalendar(task, appId) : undefined;
  return {
    schedule: task.schedule,
    ...(task.parsed?.display ? { display: task.parsed.display } : {}),
    nextRunAt: task.nextRunAt ?? null,
    enabled: task.enabled,
    ...(!task.enabled && task.disabledReason ? { disabledReason: task.disabledReason } : {}),
    ...(task.calendar !== undefined ? { calendar: task.calendar } : {}),
    ...(calendar ? { nextEligibleRunAt: calendar.nextEligibleRunAt } : {}),
    silent: task.silent === true,
    messageTrigger: task.messageTrigger ?? null,
  };
}

/**
 * Commit an already-authorized managed update through the same compound
 * operation the Dashboard PATCH uses: the scheduler re-parses a changed
 * schedule and recomputes `nextRunAt` from now (no catch-up, no immediate
 * fire), and a configured precondition is kept and rebound to the new
 * canonical task input instead of being left with a stale checksum.
 */
export function applyManagedScheduleUpdate(
  id: string,
  appId: string,
  updates: ManagedScheduleUpdate,
): { ok: true; task: ManagedScheduleUpdateReceipt } | { ok: false; error: string } {
  const { messageTrigger, ...definitionUpdates } = updates;
  // Validate the trigger against the stored task before anything is written,
  // so a refused trigger never leaves the other fields half-applied.
  let trigger: ScheduleMessageTrigger | null | undefined;
  if (messageTrigger) {
    const current = getRuntimeTask(id, appId);
    if (!current) return { ok: false, error: 'not_found_or_denied' };
    const resolved = resolveMessageTriggerForTask(current, undefined, appId, messageTrigger);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    trigger = resolved.trigger;
  } else if (messageTrigger === null) {
    trigger = null;
  }
  // A frequency change must not turn a task that keeps (or is getting) a
  // message trigger into a one-shot: message runs would then consume it.
  if (definitionUpdates.schedule !== undefined && trigger !== null) {
    const current = getRuntimeTask(id, appId);
    const keepsTrigger = trigger !== undefined || !!current?.messageTrigger;
    let parsedKind: string | undefined;
    try { parsedKind = parseSchedule(definitionUpdates.schedule).kind; } catch { parsedKind = undefined; }
    if (current && keepsTrigger && parsedKind
      && messageTriggerLifecycleConflict({ ...current, parsed: { ...current.parsed, kind: parsedKind } as ScheduledTask['parsed'] })) {
      return { ok: false, error: 'schedule_message_trigger_lifecycle_unsupported' };
    }
  }
  let task: ScheduledTask | undefined;
  if (Object.keys(definitionUpdates).length > 0) {
    let result;
    try {
      result = updateTaskWithOptionalPrecondition(id, definitionUpdates, appId);
    } catch {
      // Rolled back by the compound operation; never report a half-applied edit.
      logger.error(`[schedule-precondition] managed update failed for task ${id}`);
      return { ok: false, error: 'schedule_precondition_update_failed' };
    }
    if (!result.ok || !result.task) return { ok: false, error: result.error ?? 'not_found_or_denied' };
    task = result.task;
  }
  if (trigger !== undefined) {
    task = setMessageTrigger(id, trigger, appId);
    if (!task) return { ok: false, error: 'not_found_or_denied' };
  }
  if (!task) return { ok: false, error: 'invalid_schedule_update' };
  return { ok: true, task: receiptFor(task, appId) };
}
