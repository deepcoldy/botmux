import type { HandlerResult } from './groups-action-helpers.js';
import {
  computeButtonAvailability,
  computeDeliveryButtonAvailability,
  nextScheduleExecutionPosition,
  normalizeScheduleCardTaskInput,
} from './schedule-card-model.js';

export type OwnerScheduleWriteAction = 'pause' | 'resume' | 'delivery';
export type OwnerScheduleExecutionPosition = 'top-level' | 'topic' | 'new-topic' | 'task';

export interface OwnerScheduleMutationDeps {
  /** Synchronous authoritative owner-store read in production. */
  getTask: (id: string) => unknown;
  effectiveAppId: (task: unknown) => string | undefined;
  setEnabled: (id: string, enabled: boolean) => unknown | Promise<unknown>;
  updateDelivery: (
    id: string,
    target: OwnerScheduleExecutionPosition,
    effectiveAppId: string,
  ) => unknown | Promise<unknown>;
  toggleDelivery: (id: string, effectiveAppId: string) => unknown | Promise<unknown>;
}

/** All owner HTTP write entry points share this process-local set. Web callers
 *  and bot daemons may use different upstream processes, but they converge on
 *  the same owner daemon before reaching this boundary. */
const inFlightOwnerScheduleWrites = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mutationResult(body: unknown, status = 200): HandlerResult {
  return { status, body };
}

/**
 * Authoritative owner-side read-check-write. Production mutations are
 * synchronous, so the latest store read and mutation cannot interleave. Tests
 * may return promises to hold the lock and exercise concurrent HTTP callers.
 */
export async function mutateOwnedSchedule(
  id: string,
  action: OwnerScheduleWriteAction,
  requestedPosition: OwnerScheduleExecutionPosition | undefined,
  deps: OwnerScheduleMutationDeps,
): Promise<HandlerResult> {
  const initial = deps.getTask(id);
  if (!initial) return mutationResult({ ok: false, error: 'not_found' });
  const initialAppId = deps.effectiveAppId(initial);
  const writeKey = `${initialAppId ?? ''}\0${id}`;
  if (inFlightOwnerScheduleWrites.has(writeKey)) {
    return mutationResult({ ok: false, error: 'schedule_write_busy' });
  }
  inFlightOwnerScheduleWrites.add(writeKey);
  try {
    // Re-read after lock acquisition. This closes the window between an
    // earlier routing snapshot and entry into the authoritative write path.
    const current = deps.getTask(id);
    if (!current) return mutationResult({ ok: false, error: 'not_found' });
    const currentAppId = deps.effectiveAppId(current);
    if (currentAppId !== initialAppId) {
      return mutationResult({ ok: false, error: 'schedule_owner_changed' }, 409);
    }
    const task = normalizeScheduleCardTaskInput(current);
    if (!task) return mutationResult({ ok: false, error: 'invalid_schedule_state' }, 409);

    if (action === 'pause' || action === 'resume') {
      const matrix = computeButtonAvailability(task);
      if (matrix[action].enabled !== true) {
        return mutationResult({ ok: false, error: `schedule_${action}_unavailable` });
      }
      return mutationResult(await deps.setEnabled(id, action === 'resume'));
    }

    if (!currentAppId) return mutationResult({ ok: false, error: 'larkAppId_not_set' }, 503);
    const target = requestedPosition ?? nextScheduleExecutionPosition(task);
    const availability = computeDeliveryButtonAvailability(task, target);
    if (availability.enabled !== true) {
      const error = availability.reasonKey === 'schedules.action.delivery.taskMultiChat'
        ? 'multiple_chats_task_unsupported'
        : 'schedule_delivery_unavailable';
      return mutationResult({ ok: false, error });
    }
    if (requestedPosition) {
      const result = await deps.updateDelivery(id, target, currentAppId);
      if (isRecord(result) && result.ok === true) {
        return mutationResult({ ...result, executionPosition: target });
      }
      return mutationResult(result);
    }
    return mutationResult(await deps.toggleDelivery(id, currentAppId));
  } finally {
    inFlightOwnerScheduleWrites.delete(writeKey);
  }
}
