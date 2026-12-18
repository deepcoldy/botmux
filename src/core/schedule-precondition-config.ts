import { randomUUID } from 'node:crypto';
import * as scheduler from './scheduler.js';
import * as scheduleStore from '../services/schedule-store.js';
import { logger } from '../utils/logger.js';
import { assertSchedulePreconditionFilePathTrusted } from '../services/schedule-precondition-file.js';
import {
  SchedulePreconditionStoreError,
  abortSchedulePrecondition,
  activateSchedulePrecondition,
  ensureSchedulePreconditionRoot,
  getSchedulePreconditionSummary,
  rebindSchedulePrecondition,
  removeSchedulePrecondition,
  repairAuthoritativeTaskRootPreconditionBinding,
  resolveSchedulePrecondition,
  setSchedulePreconditionEnabled,
  stageSchedulePrecondition,
  validateSchedulePreconditionDefinition,
  validateSchedulePreconditionSource,
  type SchedulePreconditionDefinition,
  type SchedulePreconditionSource,
} from '../services/schedule-precondition-store.js';
import type { ScheduledTask } from '../types.js';
import { messageTriggerLifecycleConflict } from './schedule-message-trigger-shape.js';

export type ScheduleCreateParams = Parameters<typeof scheduler.addTask>[0];
export type ScheduleUpdateParams = Parameters<typeof scheduler.updateTask>[1];
export type ScheduleDeliveryUpdateResult = ReturnType<typeof scheduler.toggleDelivery>;

export type SchedulePreconditionCreateInput = string | SchedulePreconditionDefinition | undefined;

export type SchedulePreconditionMutation =
  | { action: 'keep' }
  | { action: 'clear' }
  | { action: 'replace'; source: SchedulePreconditionSource; enabled?: boolean }
  | { action: 'set-enabled'; enabled: boolean };

export type SchedulePreconditionUpdateInput =
  | string
  | null
  | SchedulePreconditionMutation
  | undefined;

function assertWritableSchedulePreconditionSource(source: SchedulePreconditionSource): void {
  if (source.kind === 'file') {
    // Reject lexical escapes before creating anything. Then create/tighten the
    // daemon-owned trusted root and inspect the completed layout once more so
    // a symlinked root or existing ancestor can never be authorized.
    assertSchedulePreconditionFilePathTrusted(source.path);
    ensureSchedulePreconditionRoot();
    assertSchedulePreconditionFilePathTrusted(source.path);
  }
}

function allocateTaskId(appId: string): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = randomUUID().substring(0, 8);
    if (!scheduleStore.getTask(id, appId)) return id;
  }
  throw new Error('schedule_precondition_id_allocation_failed');
}

function logRollbackFailure(taskId: string, action: string, error: unknown): void {
  logger.error(
    `[schedule-precondition] ${action} failed for task ${taskId}: `
    + `${error instanceof Error ? error.message : String(error)}`,
  );
}

/** Create a task without changing the legacy path when no condition is supplied. */
export function createTaskWithOptionalPrecondition(
  params: ScheduleCreateParams,
  appId: string,
  precondition?: SchedulePreconditionCreateInput,
  audit?: Parameters<typeof scheduler.addTask>[1],
): ScheduledTask {
  if (precondition === undefined) {
    // Keep the historical single-argument call when there is no audit payload:
    // exact call-shape assertions in the IPC suite must not see a trailing
    // explicit `undefined`.
    return audit === undefined ? scheduler.addTask(params) : scheduler.addTask(params, audit);
  }
  if (params.chatIds !== undefined) {
    const targets = scheduleStore.normalizeScheduleChatTargets(params);
    scheduler.assertScheduleChatTargetLimit(targets.chatIds ?? [targets.chatId]);
  }
  const definition = typeof precondition === 'string'
    ? precondition
    : validateSchedulePreconditionDefinition(precondition);
  if (typeof definition !== 'string') {
    assertWritableSchedulePreconditionSource(definition.source);
  }

  // A pending sidecar exists before the task row, so every observable partial
  // state fails closed. Fixed IDs let the sidecar and sandbox-writable row bind
  // to the same immutable key without storing executable material in the row.
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = allocateTaskId(appId);
    const staged = stageSchedulePrecondition(appId, id, definition);
    if (staged.previous.kind !== 'absent') {
      abortSchedulePrecondition(appId, id, staged.preconditionRef, staged.previous);
      continue;
    }

    try {
      const task = scheduler.addTask({
        ...params,
        id,
        preconditionRef: staged.preconditionRef,
      }, audit);
      if (task.preconditionRef !== staged.preconditionRef) {
        throw new Error('schedule_precondition_id_collision');
      }
      activateSchedulePrecondition(task, appId);
      return task;
    } catch (error) {
      // No half-configured task may survive a failed create. Cleanup is best
      // effort because either residue (pending sidecar or marker-only task)
      // fails closed; the original error remains the actionable one.
      try {
        scheduler.rollbackUnpublishedRuntimeTask(id, appId, staged.preconditionRef);
      } catch (cleanupError) {
        logRollbackFailure(id, 'task-row cleanup after create failure', cleanupError);
      }
      try {
        abortSchedulePrecondition(appId, id, staged.preconditionRef, staged.previous);
      } catch (cleanupError) {
        logRollbackFailure(id, 'protected-record rollback after create failure', cleanupError);
      }
      throw error;
    }
  }
  throw new Error('schedule_precondition_id_allocation_failed');
}

export interface SchedulePreconditionUpdateResult {
  ok: boolean;
  error?: string;
  task?: ScheduledTask;
  hasPrecondition?: boolean;
  preconditionEnabled?: boolean;
  preconditionSourceKind?: SchedulePreconditionSource['kind'];
}

type NormalizedMutation =
  | { action: 'keep' }
  | { action: 'clear' }
  | { action: 'replace'; definition: SchedulePreconditionDefinition }
  | { action: 'set-enabled'; enabled: boolean };

function normalizeMutation(
  input: SchedulePreconditionUpdateInput,
  existing: SchedulePreconditionDefinition | undefined,
): NormalizedMutation {
  if (input === undefined) return { action: 'keep' };
  if (input === null) return { action: 'clear' };
  if (typeof input === 'string') {
    return {
      action: 'replace',
      definition: {
        enabled: existing?.enabled ?? true,
        source: validateSchedulePreconditionSource({ kind: 'inline', script: input }),
      },
    };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('invalid_schedule_precondition_mutation');
  }
  if (input.action === 'keep') {
    if (Object.keys(input).length !== 1) throw new TypeError('invalid_schedule_precondition_keep');
    return input;
  }
  if (input.action === 'clear') {
    if (Object.keys(input).length !== 1) throw new TypeError('invalid_schedule_precondition_clear');
    return input;
  }
  if (input.action === 'set-enabled') {
    if (Object.keys(input).length !== 2 || typeof input.enabled !== 'boolean') {
      throw new TypeError('invalid_schedule_precondition_enabled');
    }
    if (!existing) throw new Error('schedule_precondition_not_configured');
    if (input.enabled) assertWritableSchedulePreconditionSource(existing.source);
    return { action: 'set-enabled', enabled: input.enabled };
  }
  if (input.action === 'replace') {
    const expectedKeys = input.enabled === undefined
      ? ['action', 'source']
      : ['action', 'enabled', 'source'];
    if (
      Object.keys(input).sort().join('\0') !== expectedKeys.sort().join('\0')
      || (input.enabled !== undefined && typeof input.enabled !== 'boolean')
    ) {
      throw new TypeError('invalid_schedule_precondition_replace');
    }
    const source = validateSchedulePreconditionSource(input.source);
    assertWritableSchedulePreconditionSource(source);
    return {
      action: 'replace',
      definition: {
        enabled: input.enabled ?? existing?.enabled ?? true,
        source,
      },
    };
  }
  throw new TypeError('invalid_schedule_precondition_action');
}

function restoreUpdatedTaskRow(
  before: ScheduledTask,
  updates: ScheduleUpdateParams,
  appId: string,
  identityBefore?: Pick<ScheduledTask, 'ownerOpenId' | 'ownerUnionId' | 'runAsClaim' | 'ownerAccess'>,
): void {
  const patch: Parameters<typeof scheduleStore.updateTask>[1] = {
    preconditionRef: before.preconditionRef,
  };
  if (updates.name !== undefined) patch.name = before.name;
  if (updates.prompt !== undefined) patch.prompt = before.prompt;
  if (updates.silent !== undefined) patch.silent = before.silent;
  if (updates.resultDelivery !== undefined) patch.resultDelivery = before.resultDelivery;
  if (updates.schedule !== undefined) {
    patch.schedule = before.schedule;
    patch.parsed = before.parsed;
    patch.nextRunAt = before.nextRunAt;
    patch.nextRunTimeZone = before.nextRunTimeZone;
    patch.cronFoldClaims = before.cronFoldClaims;
    patch.manualRunRequested = before.manualRunRequested;
  }
  if (updates.calendar !== undefined || updates.calendarDayType !== undefined) {
    patch.calendar = before.calendar;
    patch.calendarDayType = before.calendarDayType;
    patch.lastCalendarCheck = before.lastCalendarCheck;
  }
  // A resultDelivery change makes scheduler.updateTask derive the whole route
  // cluster (virtual chatId/chatIds, executionPosition/scope, topicTitle,
  // followActive). Roll every derived field back together, otherwise a failed
  // precondition rebind leaves a self-contradictory row (virtual chat but the
  // restored/cleared delivery route).
  const routeDerivedChanged = updates.deliver !== undefined
    || updates.executionPosition !== undefined
    || updates.rootMessageId !== undefined
    || updates.chatId !== undefined
    || updates.chatIds !== undefined
    || updates.resultDelivery !== undefined;
  if (routeDerivedChanged) {
    patch.deliver = before.deliver;
    patch.scope = before.scope;
    patch.executionPosition = before.executionPosition;
    patch.rootMessageId = before.rootMessageId;
    patch.topicTitle = before.topicTitle;
  }
  if (
    updates.followActive !== undefined
    || updates.executionPosition !== undefined
    || updates.deliver !== undefined
    || updates.resultDelivery !== undefined
  ) {
    patch.followActive = before.followActive;
  }
  if (updates.chatId !== undefined || updates.chatIds !== undefined || updates.resultDelivery !== undefined) {
    patch.chatId = before.chatId;
    patch.chatIds = before.chatIds ?? null;
  }
  if (updates.topicTitle !== undefined) patch.topicTitle = before.topicTitle;
  if (updates.model !== undefined) patch.model = before.model;
  if (updates.reasoningEffort !== undefined) patch.reasoningEffort = before.reasoningEffort;
  scheduler.updateRuntimeTaskState(before.id, {
    ...patch,
    chatIds: patch.chatIds === null || patch.chatIds === undefined ? undefined : [...patch.chatIds],
    // An edit that recorded a new creator also replaced who the task runs as
    // and dropped its claim. A failed edit must not keep either. (The host
    // authority re-derives a non-delegated task's control columns from these.)
    ...(updates.creator && identityBefore ? {
      ownerOpenId: identityBefore.ownerOpenId,
      ownerUnionId: identityBefore.ownerUnionId,
      runAsClaim: identityBefore.runAsClaim,
      ownerAccess: identityBefore.ownerAccess,
    } : {}),
  }, appId);
}

interface ResolvedExistingPrecondition {
  task: ScheduledTask;
  condition: ReturnType<typeof resolveSchedulePrecondition>;
}

function resolveExistingPreconditionForManagedEdit(
  task: ScheduledTask,
  appId: string,
): ResolvedExistingPrecondition {
  try {
    return { task, condition: resolveSchedulePrecondition(task, appId) };
  } catch (error) {
    if (!(error instanceof SchedulePreconditionStoreError) || error.code !== 'canonical_input_mismatch') {
      throw error;
    }

    // A host-written intent is trustworthy regardless of row provenance. It
    // proves both endpoints and may belong to a JSON-imported task whose root
    // was materialized only after enrollment.
    if (scheduler.recoverRuntimeTaskRootBinding(task, appId)) {
      const current = scheduler.getRuntimeTask(task.id, appId);
      if (!current) throw error;
      return { task: current, condition: resolveSchedulePrecondition(current, appId) };
    }

    const authority = scheduler.getScheduleAuthorityRecord(task.id, appId);
    if (authority && authority.state !== 'revoked') {
      if (authority.runtimeRootRepairProvenance === 'json-import') {
        // The imported current root is not evidence. Recovery is allowed only
        // in the opposite direction: restore the prior root proved by sidecar.
        const recovered = scheduler.rollbackJsonImportedTaskRootFromPrecondition(authority.task, appId);
        if (recovered) {
          logger.info(`[schedule-precondition] rolled back untrusted imported root during edit for task ${task.id}`);
          return { task: recovered, condition: resolveSchedulePrecondition(recovered, appId) };
        }
      } else if (repairAuthoritativeTaskRootPreconditionBinding(authority.task, appId)) {
        logger.info(`[schedule-precondition] repaired authoritative runtime root binding during edit for task ${task.id}`);
        return { task: authority.task, condition: resolveSchedulePrecondition(authority.task, appId) };
      }
    }
    throw error;
  }
}

function resultForTask(task: ScheduledTask, appId: string): SchedulePreconditionUpdateResult {
  const summary = getSchedulePreconditionSummary(task, appId);
  return summary.hasPrecondition
    ? {
        ok: true,
        task,
        hasPrecondition: true,
        preconditionEnabled: summary.enabled,
        preconditionSourceKind: summary.sourceKind,
      }
    : { ok: true, task, hasPrecondition: false };
}

/** Update task fields and its protected condition as one fail-closed operation.
 * Legacy `undefined`/`null`/string inputs remain keep/clear/replace-inline. */
export function updateTaskWithOptionalPrecondition(
  id: string,
  updates: ScheduleUpdateParams,
  appId: string,
  precondition?: SchedulePreconditionUpdateInput,
  options: { messageTriggerCleared?: boolean; messageTriggerSet?: boolean } = {},
): SchedulePreconditionUpdateResult {
  // The rollback below writes this snapshot back into the authority, so it must
  // never come from the sandbox-writable schedules.json projection.
  let before = scheduler.getRuntimeTask(id, appId);
  if (!before) return { ok: false, error: 'not_found' };
  if (scheduler.hasRuntimeTaskRootAwaitingSession(id, appId)) {
    return { ok: false, error: 'schedule_runtime_root_session_pending' };
  }

  // CLI managed updates and Dashboard edits share this seam. A schedule edit
  // must not strand an active message trigger on a lifecycle that cannot accept
  // it. The managed route may explicitly clear or newly install the trigger in
  // the same edit, so judge the post-update candidate rather than only the row.
  if (updates.schedule !== undefined
    && (options.messageTriggerSet || (before.messageTrigger && !options.messageTriggerCleared))) {
    let parsed: ScheduledTask['parsed'] | undefined;
    try { parsed = scheduler.parseSchedule(updates.schedule); } catch { /* the update path owns parse errors */ }
    if (parsed && messageTriggerLifecycleConflict({ ...before, parsed })) {
      return { ok: false, error: 'schedule_message_trigger_lifecycle_unsupported' };
    }
  }

  // Reject an oversized target change before staging or rewriting its sidecar.
  // An unchanged legacy binding remains editable even if it exceeds the cap.
  if (updates.chatId !== undefined || updates.chatIds !== undefined) {
    try {
      const targets = scheduleStore.normalizeScheduleChatTargets({
        chatId: updates.chatId ?? before.chatId,
        chatIds: updates.chatIds !== undefined ? updates.chatIds : null,
      });
      scheduler.assertScheduleChatTargetLimit(targets.chatIds ?? [targets.chatId], before.chatIds ?? [before.chatId]);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Resolution validates ref/state/instance/hash even for disabled records.
  // A malformed old condition must never be silently replaced, cleared, or
  // blessed by an ordinary task edit. Only a provably host-authoritative
  // pre-writeback runtime-root mismatch is eligible for one-time repair.
  const resolvedBefore = resolveExistingPreconditionForManagedEdit(before, appId);
  before = resolvedBefore.task;
  const existing = resolvedBefore.condition.kind === 'configured'
    ? { enabled: resolvedBefore.condition.enabled, source: resolvedBefore.condition.source }
    : undefined;
  const mutation = normalizeMutation(precondition, existing);

  // Replacement is staged before the task row changes. The pending record
  // blocks every partial state and also gives rollback a CAS token.
  const staged = mutation.action === 'replace'
    ? stageSchedulePrecondition(appId, id, mutation.definition)
    : undefined;

  // Do not expose a task-row event until the protected sidecar transition has
  // also committed. A later failure restores the row without Dashboard ever
  // observing a transient chat target or other editable value.
  const updated = scheduler.updateTask(id, updates, { deferEvent: true });
  if (!updated.ok) {
    if (staged) {
      try {
        abortSchedulePrecondition(appId, id, staged.preconditionRef, staged.previous);
      } catch (rollbackError) {
        logRollbackFailure(id, 'protected-record rollback after rejected update', rollbackError);
      }
    }
    return updated;
  }

  let task = scheduler.getRuntimeTask(id, appId);
  if (!task) {
    if (staged) {
      try {
        abortSchedulePrecondition(appId, id, staged.preconditionRef, staged.previous);
      } catch (rollbackError) {
        logRollbackFailure(id, 'protected-record rollback after task disappearance', rollbackError);
      }
    }
    return { ok: false, error: 'not_found_after_update' };
  }

  let preconditionEnableRollback: { enabled: boolean } | undefined;
  try {
    if (mutation.action === 'keep') {
      if (existing) rebindSchedulePrecondition(task, appId);
    } else if (mutation.action === 'clear') {
      if (existing) {
        // Removing executable authority before the sandbox-writable marker
        // means the only observable intermediate is marker-without-sidecar,
        // which resolve treats as an error rather than an absent condition.
        removeSchedulePrecondition(appId, id);
        scheduler.updateRuntimeTaskState(id, { preconditionRef: undefined }, appId);
      }
    } else if (mutation.action === 'set-enabled') {
      if (!existing) throw new Error('schedule_precondition_not_configured');
      rebindSchedulePrecondition(task, appId);
      task = scheduler.getRuntimeTask(id, appId);
      if (!task) throw new Error('schedule_missing_during_precondition_update');
      const enabledChanged = existing.enabled !== mutation.enabled;
      preconditionEnableRollback = { enabled: existing.enabled };
      // Retire consent before publishing the new sidecar state. A SQLite failure
      // leaves the sidecar untouched; a later sidecar failure or SIGKILL can only
      // lose consent (fail closed), never pair new work with an old live grant.
      if (enabledChanged) scheduler.invalidateSchedulePersonalRunAuthorizationForDefinitionChange(id, appId);
      setSchedulePreconditionEnabled(task, appId, mutation.enabled);
    } else {
      if (!staged) throw new Error('schedule_precondition_stage_missing');
      scheduler.updateRuntimeTaskState(id, { preconditionRef: staged.preconditionRef }, appId);
      task = scheduler.getRuntimeTask(id, appId);
      if (!task) throw new Error('schedule_missing_during_precondition_update');
      activateSchedulePrecondition(task, appId);
    }
  } catch (error) {
    // Restore only fields this operation could have changed; runtime status
    // may have advanced concurrently and must not be clobbered.
    try {
      restoreUpdatedTaskRow(before, updates, appId, updated.previousRunAs);
    } catch (rollbackError) {
      logRollbackFailure(id, 'task-row rollback after update failure', rollbackError);
    }
    if (staged) {
      try {
        abortSchedulePrecondition(appId, id, staged.preconditionRef, staged.previous);
      } catch (rollbackError) {
        logRollbackFailure(id, 'protected-record rollback after update failure', rollbackError);
      }
    }
    try {
      const restored = scheduler.getRuntimeTask(id, appId);
      if (restored && existing) {
        rebindSchedulePrecondition(restored, appId);
        if (preconditionEnableRollback) {
          setSchedulePreconditionEnabled(restored, appId, preconditionEnableRollback.enabled);
        }
      }
    } catch (rollbackError) {
      logRollbackFailure(id, 'protected-record rebind after update rollback', rollbackError);
    }
    throw error;
  }

  task = scheduler.getRuntimeTask(id, appId);
  if (!task) return { ok: false, error: 'not_found_after_update' };
  const result = resultForTask(task, appId);
  scheduler.publishScheduleTaskUpdated(id, updated.deferredEventPatch ?? {});
  return result;
}

export function removeTaskWithPrecondition(
  id: string,
  appId: string,
): { ok: boolean; error?: string } {
  const task = scheduler.getRuntimeTask(id, appId);
  if (!task) return { ok: false, error: 'not_found' };
  const result = scheduler.removeTaskForDashboard(id);
  if (!result.ok) return result;
  // scheduler.removeTaskForDashboard owns the central cleanup so CLI/card and
  // finite-repeat deletion paths receive the same protected-sidecar behavior.
  return { ok: true };
}

/** Keep a configured condition bound when a legacy delivery-toggle client
 * changes executionPosition outside the main PATCH form. */
export function toggleTaskDeliveryWithPrecondition(
  id: string,
  appId: string,
): ScheduleDeliveryUpdateResult {
  const before = scheduler.getRuntimeTask(id, appId);
  if (!before) return { ok: false, error: 'not_found' };
  if (scheduler.hasRuntimeTaskRootAwaitingSession(id, appId)) {
    return { ok: false, error: 'schedule_runtime_root_session_pending' };
  }
  const resolved = resolveExistingPreconditionForManagedEdit(before, appId);
  const configured = resolved.condition.kind === 'configured';

  const result = scheduler.toggleDelivery(id);
  if (result.ok && configured) {
    const task = scheduler.getRuntimeTask(id, appId);
    if (!task) return { ok: false, error: 'not_found_after_update' };
    rebindSchedulePrecondition(task, appId);
  }
  return result;
}
