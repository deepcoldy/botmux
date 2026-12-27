import { Cron, CronDate } from 'croner';
import { nextCronAfter } from '../utils/cron-time.js';
import { randomUUID } from 'node:crypto';
import { normalizeScheduleResultDelivery, isSchedulePrivateDelivery, SCHEDULE_PRIVATE_CHAT_ID, type ScheduleResultDelivery } from './schedule-result-targets.js';
import { realpathSync } from 'node:fs';
import * as scheduleStore from '../services/schedule-store.js';
import type { ScheduleOwner, ScheduleReasoningEffort } from '../services/schedule-store.js';
import {
  rebindSchedulePreconditionForRuntimeRoot,
  removeSchedulePrecondition,
  repairAuthoritativeTaskRootPreconditionBinding,
  resolveSchedulePrecondition,
  proveSchedulePreconditionRootRollback,
  SchedulePreconditionStoreError,
} from '../services/schedule-precondition-store.js';
import { checkTaskCalendar, manualCalendarCheck, normalizeCalendarBinding, normalizeCalendarDayType } from '../services/work-calendar.js';
import { appendScheduleRunLog, queryScheduleRunLogs, removeScheduleRunLogs, retainedNativeScheduleLogs } from '../services/schedule-run-log-store.js';
import type { ScheduleRunLogEntry, ScheduleRunTargetResult } from '../services/schedule-run-log-store.js';
import { safeCollectScheduleRunSessions } from '../services/schedule-run-sessions.js';
import { listSessions } from '../services/session-store.js';
import type { ScheduledTaskPreconditionOutcome } from '../services/schedule-precondition-gate.js';
import { scheduleTimeZone, zonedTomorrowAt } from '../utils/timezone.js';
import { emitHookEvent } from '../services/hook-runner.js';
import { emitPluginObservationLazy } from './plugins/observations/dispatcher.js';
import { buildScheduleSettledObservation } from './plugins/observations/emitters.js';
import { logger } from '../utils/logger.js';
import { dashboardEventBus } from './dashboard-events.js';
import type {
  ScheduledTask,
  ParsedSchedule,
  ScheduleDeferredTargetState,
  ScheduleExecutionPosition,
  ScheduleNotifyEvent,
  ScheduleRunAsClaim,
  ScheduledTaskDeferredContext,
  ScheduleMessageTrigger,
  ScheduleMessageTriggerAttachment,
} from '../types.js';
import { parseChineseCronStep } from './schedule-cron-step.js';
import { parseEnglishSchedule } from './schedule-english-nl.js';
import { parseScheduleRunAsClaim } from './schedule-run-as.js';
import { assertScheduleTaskGeneration, scheduleTaskAuthorizationFingerprint } from './schedule-task-generation.js';
import {
  completeUntilDone,
  isUntilDoneClosed,
  isUntilDoneFinalRun,
  isUntilDoneOpen,
  markUntilDoneFinalRun,
  recordMissed,
  recordRunOutcome,
  releaseUntilDoneFinalRun,
  resolveUntilDoneConfig,
  scheduleNotificationsFor,
  settleUntilDoneRun,
  settleUntilDoneSkip,
  untilDoneDeadlineDue,
  untilDoneResumeNextRunAt,
  type UntilDoneConfigInput,
} from '../services/schedule-until-done.js';
import type {
  ScheduleAuthorityStore,
  ScheduleRuntimeRootTransitionReason,
} from '../services/schedule-authority-store.js';
import type { CommitDelegatedScheduleResult, DelegatedScheduleControl } from '../services/schedule-authority-store.js';
import { assertScheduleTopicTitleTemplateValid } from './schedule-topic-title.js';
import { isManualScheduleRun, parseScheduledTurnId } from './scheduled-turn-provenance.js';
import {
  decideMessageTrigger,
  messageTriggerIneligibleReason,
  normalizeMessageTriggerPayload,
  type MessageTriggerFireResult,
  type MessageTriggerPayload,
} from './schedule-message-trigger.js';
import type {
  DurableScheduleFireRecord,
  DurableScheduleGate,
  DurableScheduleSettlement,
} from '../services/durable-schedule-coordinator.js';

export interface ScheduleExecutionContext {
  runId: string;
  /** A native gateway can return an unpersisted receipt for atomic settlement. */
  nativePendingLog?: ScheduleRunLogEntry;
  /** `message`: fired by a bot message matching the task's messageTrigger
   *  (see fireTaskByMessage). Admitted like `dashboard` (a one-off run that
   *  may run a paused task once and bypasses the work calendar). */
  trigger: 'scheduler' | 'dashboard' | 'message';
  startedAt: string;
  /** `trigger: 'message'` only: the message that fired this run. */
  triggerMessageId?: string;
  /** `trigger: 'message'` only: the matched bot sender id. */
  triggerSenderId?: string;
  /** `trigger: 'message'` only: bounded message text / attachment list,
   *  handed to the run as untrusted data. */
  triggerMessageContent?: string;
  triggerMessageAttachments?: ScheduleMessageTriggerAttachment[];
}

// Callback set by daemon to execute a scheduled task
let executeCallback: ((task: ScheduledTask, context: ScheduleExecutionContext) => Promise<ScheduledTaskPreconditionOutcome | void>) | null = null;
/** Daemon-installed delivery for opt-in owner notifications (`task.notify`). */
let scheduleNotifier: ((task: ScheduledTask, event: ScheduleNotifyEvent) => Promise<void> | void) | null = null;
let tickTimer: NodeJS.Timeout | null = null;
let initialTickTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
let schedulerGeneration = 0;
// Last effective schedule timezone seen by the tick loop. When it changes
// (dashboard config / env / host), enabled CRON tasks' persisted nextRunAt was
// computed under the OLD zone and must be recomputed — otherwise they'd fire
// once at the stale wall-clock time. null = not yet initialized (first tick).
let lastTickTz: string | null = null;
// Keep the exact replacement from the time of a zone change if its write
// fails. Recomputing after it became due could skip it or fire the old plan.
const pendingCronRealigns = new Map<string, {
  timezone: string; schedule: string; previous?: string; previousZone?: string; nextRunAt: string;
}>();

/** Owner-filter state — each daemon process runs its own scheduler but only
 *  executes tasks whose larkAppId matches.  Legacy tasks without a larkAppId
 *  fall through to the "primary" daemon (bot-0), matching pre-refactor behavior. */
let ownerAppId: string | null = null;
let ownerIsPrimary = false;
let authorityStore: ScheduleAuthorityStore | null = null;
let authorityUnavailable: string | null = null;
let durableScheduleGate: DurableScheduleGate | null = null;
let tickInFlight: Promise<void> | null = null;
const durableClaimOccurrenceByRunId = new Map<string, string>();
type DurableSettlementInput = Parameters<DurableScheduleGate['settleOccurrence']>[0];
const pendingDurableSettlements = new Map<string, { gate: DurableScheduleGate; input: DurableSettlementInput }>();
const publishingDurableSettlements = new Set<string>();
const inFlightDurableSettlements = new Set<Promise<void>>();
const inFlightScheduleAdmissions = new Set<Promise<void>>();
type DurableTerminalInput = Parameters<NonNullable<DurableScheduleGate['publishUntilDoneTerminal']>>[0];
const pendingDurableTerminals = new Map<string, { gate: DurableScheduleGate; input: DurableTerminalInput }>();
const durableAdmissionRecoveryRunIds = new Set<string>();

/** Installed only in `BOTMUX_COORDINATION_MODE=primary` daemons to deduplicate
 *  automatic scheduled task firings across replicas and yield while draining. */
export function setDurableScheduleGate(gate: DurableScheduleGate | null): void {
  durableScheduleGate = gate;
  if (!gate) {
    durableClaimOccurrenceByRunId.clear();
    pendingDurableSettlements.clear();
    pendingDurableTerminals.clear();
    durableAdmissionRecoveryRunIds.clear();
  }
}

function startDurableSettlementPublication(
  gate: DurableScheduleGate,
  input: DurableSettlementInput,
): void {
  if (publishingDurableSettlements.has(input.runId)) return;
  pendingDurableSettlements.set(input.runId, { gate, input });
  publishingDurableSettlements.add(input.runId);
  const publication = (async () => {
    const result = await gate.settleOccurrence(input);
    if (result.kind === 'settled') {
      pendingDurableSettlements.delete(input.runId);
      durableClaimOccurrenceByRunId.delete(input.runId);
    } else if (result.reason === 'run_mismatch' || result.reason === 'claim_not_found' || result.reason === 'already_settled') {
      // A newer claim or an already-fenced record makes this old publication
      // terminally inapplicable. Retrying it cannot succeed and would leak state.
      pendingDurableSettlements.delete(input.runId);
      durableClaimOccurrenceByRunId.delete(input.runId);
    } else {
      logger.debug(`[scheduler] durable settlement for ${input.task.id}/${input.runId} deferred: ${result.reason}`);
    }
  })().catch(error => {
    logger.warn(`[scheduler] durable settlement for ${input.task.id}/${input.runId} failed: ${String(error)}`);
  }).finally(() => {
    publishingDurableSettlements.delete(input.runId);
    inFlightDurableSettlements.delete(publication);
  });
  inFlightDurableSettlements.add(publication);
}

function startDurableTerminalPublication(
  gate: DurableScheduleGate,
  input: DurableTerminalInput,
): void {
  const publish = gate.publishUntilDoneTerminal;
  if (!publish) return;
  const pendingKey = `${input.larkAppId}:${input.task.id}`;
  const publishingKey = `terminal:${pendingKey}`;
  // Always record the newest generation before checking the in-flight marker.
  pendingDurableTerminals.set(pendingKey, { gate, input });
  if (publishingDurableSettlements.has(publishingKey)) return;
  publishingDurableSettlements.add(publishingKey);
  const publication = (async () => {
    const result = await publish.call(gate, input);
    if ((result.kind === 'published' || result.reason === 'terminal_mismatch')
      && pendingDurableTerminals.get(pendingKey)?.input === input) {
      pendingDurableTerminals.delete(pendingKey);
    }
  })().catch(error => {
    logger.warn(`[scheduler] durable terminal publication for ${input.task.id} failed: ${String(error)}`);
  }).finally(() => {
    publishingDurableSettlements.delete(publishingKey);
    inFlightDurableSettlements.delete(publication);
    const newest = pendingDurableTerminals.get(pendingKey);
    if (newest && newest.input !== input) {
      startDurableTerminalPublication(newest.gate, newest.input);
    }
  });
  inFlightDurableSettlements.add(publication);
}

function publishDurableUntilDoneTerminal(
  task: ScheduledTask,
  untilDone: ScheduledTask['untilDone'],
): void {
  if (!durableScheduleGate?.publishUntilDoneTerminal || !untilDone || untilDone.status === 'open') return;
  const larkAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
  if (!larkAppId) return;
  startDurableTerminalPublication(durableScheduleGate, {
    task,
    larkAppId,
    untilDone: untilDone as DurableTerminalInput['untilDone'],
  });
}

function retryPendingDurableSettlements(): void {
  for (const { gate, input } of pendingDurableSettlements.values()) {
    startDurableSettlementPublication(gate, input);
  }
  for (const { gate, input } of pendingDurableTerminals.values()) {
    startDurableTerminalPublication(gate, input);
  }
}

/** Best-effort barrier used during daemon shutdown and deterministic tests. A
 *  failed write stays pending for the next tick; shutdown never turns it into a
 *  false successful settlement. */
export async function flushDurableScheduleSettlements(
  options: { awaitAdmissions?: boolean } = {},
): Promise<void> {
  if (options.awaitAdmissions) await Promise.all([...inFlightScheduleAdmissions]);
  retryPendingDurableSettlements();
  while (inFlightDurableSettlements.size > 0) {
    await Promise.all([...inFlightDurableSettlements]);
  }
}

function finiteRepeatTimes(task: ScheduledTask): number | undefined {
  const times = task.repeat?.times;
  return typeof times === 'number' && Number.isSafeInteger(times) && times > 0 ? times : undefined;
}

function publishDurableSettlement(
  before: ScheduledTask,
  runId: string | undefined,
  outcome: DurableScheduleSettlement['outcome'],
  options: { recovery?: boolean } = {},
): void {
  if (!durableScheduleGate || !runId || before.lastRunId !== runId) return;
  if (!options.recovery && runHasTerminalOutcome(before, runId)) return;
  const finalBefore = isUntilDoneFinalRun(before, runId);
  const repeatTimes = finiteRepeatTimes(before);
  const recoveryState = before.untilDone;
  const recoveryDeadline = recoveryState?.deadline ? Date.parse(recoveryState.deadline) : Number.NaN;
  const recoveryLastRun = before.lastRunAt ? Date.parse(before.lastRunAt) : Number.NaN;
  const recoveryUntilDone = !!options.recovery && !!recoveryState
    && (recoveryState.status !== 'open' || !!recoveryState.finalRetryAt
      || (before.lastStatus === 'skipped' && !recoveryState.finalRunId))
    && Number.isFinite(recoveryDeadline) && Number.isFinite(recoveryLastRun)
    && recoveryLastRun >= recoveryDeadline;
  if (!finalBefore && !repeatTimes && !recoveryUntilDone) return;

  const after = runtimeTask(before.id, before.larkAppId);
  if (after?.lastRunId === runId && after.lastStatus === 'deferred' && after.deferredRun?.runId === runId) return;
  const settlement: DurableScheduleSettlement = {
    outcome,
    settledAt: Date.now(),
  };
  if (repeatTimes) {
    const previous = before.repeat?.completed ?? 0;
    const completed = options.recovery || outcome === 'skipped' ? previous : previous + 1;
    settlement.repeat = { completed, exhausted: completed >= repeatTimes };
  }
  const untilDone = finalBefore ? after?.untilDone : recoveryUntilDone ? recoveryState : undefined;
  if (finalBefore && !untilDone) return;
  if (finalBefore && after && isUntilDoneFinalRun(after, runId)) return;
  if (untilDone) {
    const { finalRunId: _final, ...remoteState } = untilDone;
    settlement.untilDone = remoteState;
  }
  if (!settlement.repeat && !settlement.untilDone) return;
  const larkAppId = before.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
  if (!larkAppId) return;
  startDurableSettlementPublication(durableScheduleGate, {
    task: before,
    larkAppId,
    runId,
    ...(durableClaimOccurrenceByRunId.has(runId)
      ? { occurrenceKey: durableClaimOccurrenceByRunId.get(runId)! }
      : {}),
    settlement,
  });
}

/** Compensate a shared claim whose local admission was refused. No model
 * dispatch occurred, so repeat is not consumed and a closing key may be retried. */
function publishDurableUnadmittedClaim(task: ScheduledTask, runId: string): void {
  const occurrenceKey = durableClaimOccurrenceByRunId.get(runId);
  if (!durableScheduleGate || !occurrenceKey) return;
  const larkAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
  if (!larkAppId) return;
  const settlement: DurableScheduleSettlement = { outcome: 'skipped', settledAt: Date.now() };
  if (finiteRepeatTimes(task)) {
    settlement.repeat = { completed: task.repeat?.completed ?? 0, exhausted: false };
  }
  if (task.untilDone) {
    const { finalRunId: _final, finalRetryAt: _retry, ...released } = task.untilDone;
    settlement.untilDone = released;
  }
  if (!settlement.repeat && !settlement.untilDone) return;
  startDurableSettlementPublication(durableScheduleGate, {
    task, larkAppId, runId, occurrenceKey, settlement,
  });
}

/** Installed only in daemon processes. CLI processes keep using the JSON
 * projection for display, but all daemon execution/mutation uses SQLite. */
export function setScheduleAuthorityStore(store: ScheduleAuthorityStore | null): void {
  authorityStore = store;
  authorityUnavailable = null;
}

/** Keep the daemon alive when authority bootstrap fails, while ensuring the
 * projection can neither execute nor accept mutations as a fallback. */
export function setScheduleAuthorityUnavailable(error: unknown): void {
  authorityStore = null;
  authorityUnavailable = error instanceof Error ? error.message : String(error);
}

export function assertScheduleAuthorityAvailable(): void {
  if (authorityUnavailable) {
    throw new Error(`schedule_authority_store_unavailable: ${authorityUnavailable}`);
  }
}

/** Daemon-owned runtime state update used by session materialization/recovery.
 * Delegated and migrated tasks update the SQLite authority first and then the
 * JSON projection; standalone callers retain the legacy store behavior. */
export function updateRuntimeTaskState(
  id: string,
  updates: Partial<ScheduledTask>,
  appId?: string,
): boolean {
  assertScheduleAuthorityAvailable();
  return !!mutateRuntimeTask(id, task => ({ ...task, ...updates }), appId);
}

export type RuntimeTaskRootBindReason = ScheduleRuntimeRootTransitionReason;

/** Replay one exact host-written root transition. The authority COMMIT and the
 * pending intent are atomic; this second step finishes the sidecar and clears
 * the intent only after the protected record is current (or already was when a
 * crash happened between sidecar fsync and intent cleanup). */
export function recoverRuntimeTaskRootBinding(task: ScheduledTask, appId?: string): boolean {
  if (authorityUnavailable || !authorityStore) return false;
  const effectiveAppId = authorityAppId(appId ?? task.larkAppId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return false;
  const pending = authorityStore.getPendingRuntimeRootTransition(effectiveAppId, task.id);
  if (!pending) return false;

  const preconditionAppId = pending.afterTask.larkAppId ?? effectiveAppId;
  let alreadyBound = false;
  try {
    const resolved = resolveSchedulePrecondition(pending.afterTask, preconditionAppId);
    alreadyBound = pending.transition.preconditionRef
      ? resolved.kind === 'configured'
      : resolved.kind === 'none';
  } catch (error) {
    if (!(error instanceof SchedulePreconditionStoreError) || error.code !== 'canonical_input_mismatch') {
      throw error;
    }
  }
  if (!alreadyBound) {
    if (!pending.transition.preconditionRef) {
      throw new Error('schedule_runtime_root_transition_precondition_missing');
    }
    rebindSchedulePreconditionForRuntimeRoot(pending.beforeTask, pending.afterTask, preconditionAppId);
  }
  if (pending.transition.awaitSession) {
    if (pending.transition.state === 'pending') {
      authorityStore.markRuntimeRootTransitionAwaitingSession(
        effectiveAppId,
        task.id,
        pending.transition.afterCanonicalInputHash,
      );
      return true;
    }
    // The sidecar is ready, but the published fresh root must remain pinned
    // until a real session owns it. Returning false means no NEW recovery was
    // needed; callers must still honor getRuntimeTaskRootAwaitingSession.
    return false;
  }
  authorityStore.completeRuntimeRootTransition(
    effectiveAppId,
    task.id,
    pending.transition.afterCanonicalInputHash,
  );
  return true;
}

/** A published followActive fresh root remains forced until a session accepts
 * its first dispatch. This is what prevents a recovered fire with no OPEN
 * session from resolving as "fresh" a second time. */
export function getRuntimeTaskRootAwaitingSession(id: string, appId?: string): string | undefined {
  if (authorityUnavailable || !authorityStore) return;
  const effectiveAppId = authorityAppId(appId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return;
  const pending = authorityStore.getPendingRuntimeRootTransition(effectiveAppId, id);
  return pending?.transition.awaitSession ? pending.transition.afterRootMessageId : undefined;
}

export function hasRuntimeTaskRootAwaitingSession(id: string, appId?: string): boolean {
  if (authorityUnavailable || !authorityStore) return false;
  const effectiveAppId = authorityAppId(appId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return false;
  return authorityStore.getPendingRuntimeRootTransition(effectiveAppId, id)?.transition.awaitSession === true;
}

/** Complete the session half of a fresh-root transition. The caller invokes
 * this only after a worker accepted the turn; failure is safe to retry on a
 * later fire because the awaiting intent still pins the same root. */
export function completeRuntimeTaskRootSession(id: string, rootMessageId: string, appId?: string): boolean {
  if (authorityUnavailable || !authorityStore) return false;
  const effectiveAppId = authorityAppId(appId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return false;
  const pending = authorityStore.getPendingRuntimeRootTransition(effectiveAppId, id);
  if (!pending?.transition.awaitSession) return false;
  if (pending.transition.afterRootMessageId !== rootMessageId) {
    throw new Error('schedule_runtime_root_session_root_mismatch');
  }
  authorityStore.completeRuntimeRootSession(effectiveAppId, id, pending.transition.afterCanonicalInputHash);
  return true;
}

/** Trusted recovery for a first-JSON-enrollment mismatch. Do not move the
 * sidecar forward to the imported root. Instead, roll the authority root back
 * to the exact prior value proved by its protected record, then re-resolve. */
export function rollbackJsonImportedTaskRootFromPrecondition(
  task: ScheduledTask,
  appId?: string,
): ScheduledTask | undefined {
  if (authorityUnavailable || !authorityStore) return;
  const effectiveAppId = authorityAppId(appId ?? task.larkAppId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return;
  const record = authorityStore.getRecord(effectiveAppId, task.id);
  if (!record || record.state === 'revoked' || record.runtimeRootRepairProvenance !== 'json-import') return;
  const proof = proveSchedulePreconditionRootRollback(record.task, effectiveAppId);
  if (!proof) return;

  const updated = mutateRuntimeTask(task.id, current => (
    current.rootMessageId === record.task.rootMessageId
      ? { ...current, rootMessageId: proof.rootMessageId }
      : undefined
  ), effectiveAppId);
  if (!updated || updated.rootMessageId !== proof.rootMessageId) return;
  // The proof was read under the sidecar lock; verify once more after the
  // authority CAS so a concurrent protected-record transition cannot be
  // mistaken for a successful recovery.
  resolveSchedulePrecondition(updated, updated.larkAppId ?? effectiveAppId);
  dashboardEventBus.publish({
    type: 'schedule.updated',
    body: { id: task.id, patch: { rootMessageId: updated.rootMessageId ?? null } },
  });
  return updated;
}

/**
 * Host-trusted runtime `rootMessageId` writeback (dedicated per-task topic
 * first-fire materialization or `followActive` landing-point update).
 *
 * With the daemon authority, the root update and a before/after-hash transition
 * intent commit atomically. Sidecar failure leaves BOTH the published root and
 * its pending intent in place, so the current/next fire fails closed and can
 * replay the exact transition without posting a replacement topic seed.
 */
export function bindRuntimeTaskRootMessageId(
  id: string,
  rootMessageId: string,
  appId?: string,
  reason: RuntimeTaskRootBindReason = 'task-materialize',
  options: { awaitSession?: boolean } = {},
): boolean {
  assertScheduleAuthorityAvailable();
  const normalizedRoot = rootMessageId.trim();
  if (!normalizedRoot) throw new Error('invalid_runtime_root_message_id');

  const effectiveAppId = authorityAppId(appId);
  let capturedBefore: ScheduledTask | undefined;
  let changed = false;
  const mutate = (current: ScheduledTask): ScheduledTask | undefined => {
    capturedBefore = structuredClone(current);
    if (reason === 'task-materialize') {
      if (current.executionPosition !== 'task') return undefined;
      if (current.rootMessageId?.trim()) return undefined;
    } else {
      if (current.followActive !== true) return undefined;
      if (current.executionPosition !== undefined && current.executionPosition !== 'topic') return undefined;
      if (current.rootMessageId === normalizedRoot) return undefined;
    }
    changed = true;
    return { ...current, rootMessageId: normalizedRoot };
  };

  if (authorityStore && effectiveAppId && authorityStore.isInitialized(effectiveAppId)) {
    const updated = authorityStore.updateTask(effectiveAppId, id, mutate, {
      reason,
      afterRoot: normalizedRoot,
      awaitSession: options.awaitSession,
    });
    if (!updated) return false;
    project(updated);
    // Also completes a pending intent when this call was a no-op because the
    // authority root had already committed before an earlier failure.
    recoverRuntimeTaskRootBinding(updated, effectiveAppId);
    return true;
  }

  // Standalone legacy callers have no host SQLite in which to persist an
  // intent. Keep the original rollback semantics; daemon runtime paths above
  // never use this compatibility branch.
  const updated = mutateRuntimeTask(id, mutate, appId);
  if (!updated || !capturedBefore) return false;
  if (!changed) return true;

  const preconditionAppId = updated.larkAppId ?? effectiveAppId;
  if (preconditionAppId || updated.preconditionRef !== undefined) {
    try {
      rebindSchedulePreconditionForRuntimeRoot(capturedBefore, updated, preconditionAppId ?? '');
    } catch (error) {
      try {
        mutateRuntimeTask(id, current => (
          current.rootMessageId === normalizedRoot
            ? { ...current, rootMessageId: capturedBefore!.rootMessageId }
            : undefined
        ), appId);
      } catch (rollbackError) {
        logger.error(
          `[schedule-precondition] task-root rollback failed for task ${id}: `
          + `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
      throw error;
    }
  }
  return true;
}

/** Recover exact pending transitions first. Only rows that were already
 * authoritative when this migration shipped retain the legacy prior-hash
 * repair; first-JSON-enrollment rows never gain that privilege on reboot. */
export function repairAuthoritativePreconditionBindings(
  appId: string,
  tasks: readonly ScheduledTask[],
): number {
  let repaired = 0;
  for (const task of tasks) {
    try {
      const recovered = recoverRuntimeTaskRootBinding(task, appId);
      const record = authorityStore?.getRecord(appId, task.id);
      const legacyRepaired = record && record.state !== 'revoked'
        && record.runtimeRootRepairProvenance !== 'json-import'
        ? repairAuthoritativeTaskRootPreconditionBinding(task, appId)
        : false;
      if (recovered || legacyRepaired) {
        repaired += 1;
        logger.info(
          `[schedule-precondition] ${recovered ? 'replayed pending' : 'repaired legacy'} runtime root binding for task ${task.id}`,
        );
      }
    } catch (error) {
      logger.warn(
        `[schedule-precondition] skipped repair for task ${task.id}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return repaired;
}

export function rollbackUnpublishedRuntimeTask(id: string, appId: string, expectedPreconditionRef?: string): boolean {
  assertScheduleAuthorityAvailable();
  // Creation may commit authority even when its JSON projection fails. Match
  // the staged binding against runtime authority, never against that projection.
  if (expectedPreconditionRef !== undefined
    && runtimeTask(id, appId)?.preconditionRef !== expectedPreconditionRef) return false;
  if (!authorityStore?.isInitialized(appId)) return scheduleStore.removeTask(id, appId);
  const removed = authorityStore.rollbackUnpublishedDirectCreate(appId, id);
  if (removed) scheduleStore.removeAuthoritativeTaskProjection(id, appId);
  return removed;
}

function authorityAppId(appId?: string): string | undefined {
  const getScope = (scheduleStore as { getScheduleScope?: () => string | null }).getScheduleScope;
  return appId ?? ownerAppId ?? (typeof getScope === 'function' ? getScope() ?? undefined : undefined);
}

function runtimeTasks(strict = false): ScheduledTask[] {
  if (strict) assertScheduleAuthorityAvailable();
  if (authorityUnavailable) return [];
  const appId = authorityAppId();
  if (authorityStore && appId && authorityStore.isInitialized(appId)) return authorityStore.listTasks(appId);
  return strict ? scheduleStore.listTasksStrict() : scheduleStore.listTasks();
}

/** For displays that must distinguish an unavailable inventory from zero tasks. */
export function getRuntimeTasksStrict(): ScheduledTask[] {
  return runtimeTasks(true);
}

/** Every task of this daemon's bot as the daemon executes it (authority rows
 *  once enrolled; empty while authority is unavailable). */
export function getRuntimeTasks(): ScheduledTask[] {
  return runtimeTasks();
}

/** The task as the daemon executes it: the host authority row once the app is
 *  enrolled, never the agent-writable schedules.json projection; undefined
 *  while authority is unavailable. Runtime writes (updateRuntimeTaskState)
 *  land here first, so read-after-write within one fire is consistent. */
export function getRuntimeTask(id: string, appId?: string): ScheduledTask | undefined {
  return runtimeTask(id, appId);
}

/** Register only a turn minted by this claimed host execution. */
export function admitManualRunTurn(id: string, runId: string, turnId: string, appId: string): boolean {
  if (parseScheduledTurnId(turnId) !== id) return false;
  let admitted = false;
  mutateRuntimeTask(id, task => {
    if (!isManualScheduleRun(task, runId)) return;
    admitted = true;
    return { ...task, manualRunAuthorization: { runId,
      turnIds: [...new Set([...task.manualRunAuthorization!.turnIds, turnId])] } };
  }, appId);
  return admitted;
}

/** Retract only the never-dispatched continuation; retain the original manual run. */
export function revokeManualRunTurn(id: string, runId: string, turnId: string, appId: string): void {
  mutateRuntimeTask(id, task => {
    if (!isManualScheduleRun(task, runId) || !task.manualRunAuthorization?.turnIds.includes(turnId)) return;
    return { ...task, manualRunAuthorization: { runId,
      turnIds: task.manualRunAuthorization.turnIds.filter(id => id !== turnId) } };
  }, appId);
}

function runtimeTask(id: string, appId?: string): ScheduledTask | undefined {
  if (authorityUnavailable) return;
  if (!authorityStore) return scheduleStore.getTask(id, appId);
  const effectiveAppId = authorityAppId(appId);
  if (!effectiveAppId || !authorityStore?.isInitialized(effectiveAppId)) {
    return scheduleStore.getTask(id, appId);
  }
  const record = authorityStore.getRecord(effectiveAppId, id);
  return record?.state === 'revoked' ? undefined : record?.task;
}

export function getScheduleAuthorityRecord(
  id: string,
  appId?: string,
): import('../services/schedule-authority-store.js').ScheduleAuthorityRecord | undefined {
  if (authorityUnavailable || !authorityStore) return undefined;
  const effectiveAppId = authorityAppId(appId);
  if (!effectiveAppId || !authorityStore.isInitialized(effectiveAppId)) return undefined;
  return authorityStore.getRecord(effectiveAppId, id);
}

export function getSchedulePersonalRunAuthorization(id: string, appId: string):
  import('./schedule-personal-run-authorization.js').SchedulePersonalRunAuthorizationSnapshot | undefined {
  if (authorityUnavailable || !authorityStore?.isInitialized(appId)) return undefined;
  return authorityStore.personalRunAuthorization(appId, id);
}

export function setSchedulePersonalRunAuthorization(id: string, appId: string,
  input: import('./schedule-personal-run-authorization.js').SchedulePersonalRunAuthorizationUpdate):
  import('./schedule-personal-run-authorization.js').SchedulePersonalRunAuthorizationSnapshot {
  if (authorityUnavailable || !authorityStore?.isInitialized(appId)) throw new Error('schedule_authority_unavailable');
  return authorityStore.setPersonalRunAuthorization(appId, id, input);
}

let afterPersonalDefinitionInvalidationTestHook: (() => void) | undefined;
export function __setSchedulePersonalDefinitionInvalidationTestHook(hook?: () => void): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('schedule personal definition hook is test-only');
  afterPersonalDefinitionInvalidationTestHook = hook;
}

export function invalidateSchedulePersonalRunAuthorizationForDefinitionChange(id: string, appId: string): void {
  if (authorityUnavailable) throw new Error('schedule_authority_unavailable');
  // Projection-only apps cannot hold a personal grant; preserve their legacy
  // precondition toggle. An explicitly unavailable store still fails closed.
  if (!authorityStore?.isInitialized(appId)) return;
  authorityStore.invalidatePersonalRunAuthorizationForDefinitionChange(appId, id);
  afterPersonalDefinitionInvalidationTestHook?.();
}

export function registerBackgroundExecution(job: import('./background-execution-policy.js').BackgroundExecutionRegistration): void {
  if (authorityUnavailable || !authorityStore) throw new Error('schedule_authority_unavailable');
  authorityStore.registerBackgroundExecution(job);
}

export function backgroundExecutions(appId: string, sessionId: string): import('./background-execution-policy.js').BackgroundExecutionRegistration[] {
  if (authorityUnavailable || !authorityStore || !authorityStore.isInitialized(appId)) return [];
  return authorityStore.backgroundExecutions(appId, sessionId);
}

export function revokeBackgroundExecution(id: string): void {
  if (authorityUnavailable || !authorityStore) throw new Error('schedule_authority_unavailable');
  authorityStore.revokeBackgroundExecution(id);
}

/** Fire-time guard for tasks created through a live conversation turn.
 *
 * Every such task has a non-null authority `targetTurnId` (direct and
 * delegated alike) and its workingDir was canonicalized before it was
 * persisted; workingDir is immutable after creation (no update path writes it).
 * So a stored value that no longer equals its own realpath can only mean the
 * directory — or an ancestor the agent can write — was swapped for a symlink
 * after creation, and spawning would grant the link target readWrite. Host
 * (`!ds`) and legacy rows have no targetTurnId and are never re-checked, so a
 * symlinked `$HOME` does not stop them. Reads the authority record, never the
 * sandbox-writable JSON projection. Returns the refusal reason, or undefined. */
export function scheduledWorkingDirSwapReason(task: ScheduledTask): string | undefined {
  const appId = authorityAppId(task.larkAppId);
  if (!authorityStore || !appId || !authorityStore.isInitialized(appId)) return;
  const record = authorityStore.getRecord(appId, task.id);
  if (!record?.targetTurnId) return;
  const stored = record.task.workingDir;
  let real: string | undefined;
  try { real = realpathSync(stored); } catch { /* missing → refuse below */ }
  if (real === stored && task.workingDir === stored) return;
  return `schedule_working_dir_swapped: task ${task.id} workingDir ${stored} now resolves to `
    + `${real ?? '(missing)'}${task.workingDir === stored ? '' : ` (fire input ${task.workingDir})`}`;
}

function project(task: ScheduledTask): ScheduledTask {
  try { scheduleStore.projectAuthoritativeTask(task, task.larkAppId); }
  catch (error) { logger.warn(`[scheduler] failed to refresh projection for ${task.id}: ${error}`); }
  return task;
}

function mutateRuntimeTask(
  id: string,
  mutate: (task: ScheduledTask) => ScheduledTask | undefined,
  appId?: string,
  expectedFingerprint?: string,
): ScheduledTask | undefined {
  if (!authorityStore) {
    const before = scheduleStore.getTask(id, appId);
    if (!before) return;
    const next = mutate({ ...before });
    if (!next) return before;
    const patch: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(next)])) {
      if (!Object.is((before as any)[key], (next as any)[key])) patch[key] = (next as any)[key];
    }
    if (expectedFingerprint !== undefined) scheduleStore.updateTask(id, patch, appId, expectedFingerprint);
    else if (appId === undefined) scheduleStore.updateTask(id, patch);
    else scheduleStore.updateTask(id, patch, appId);
    return next;
  }
  const effectiveAppId = authorityAppId(appId);
  if (effectiveAppId && authorityStore?.isInitialized(effectiveAppId)) {
    const task = expectedFingerprint === undefined
      ? authorityStore.updateTask(effectiveAppId, id, mutate)
      : authorityStore.updateTask(effectiveAppId, id, mutate, undefined, expectedFingerprint);
    return task ? project(task) : undefined;
  }
  return undefined;
}

const TICK_INTERVAL_MS = 30_000;          // poll every 30s
const ONESHOT_GRACE_SECONDS = 120;        // one-shots fire even if <2min late
const MIN_GRACE_SECONDS = 120;            // catch-up window lower bound
const MAX_GRACE_SECONDS = 2 * 60 * 60;    // catch-up window upper bound (2h)

function emitScheduleFiredHook(
  task: ScheduledTask,
  status: 'ok' | 'error' | 'skipped',
  error?: unknown,
  runId?: string,
): void {
  const chatIds = task.chatIds
    ? scheduleStore.effectiveScheduleChatIds(task)
    : [task.chatId];
  emitHookEvent('schedule.fired', {
    id: task.id,
    name: task.name,
    schedule: task.schedule,
    status,
    error: error ? (error instanceof Error ? error.message : String(error)) : undefined,
    chatId: task.chatId,
    // Preserve the exact legacy hook payload for single-chat tasks while
    // exposing every independently dispatched target for multi-chat tasks.
    ...(chatIds.length > 1 ? { chatIds } : {}),
    rootMessageId: task.rootMessageId,
    chatType: task.chatType,
    scope: task.scope,
    larkAppId: task.larkAppId,
    runAt: Date.now(),
  });
  const obsAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
  if (obsAppId) {
    emitPluginObservationLazy(obsAppId, 'schedule.run', () =>
      buildScheduleSettledObservation({ task, status, runId, error }));
  }
}

export function setExecuteCallback(
  cb: (task: ScheduledTask, context: ScheduleExecutionContext) => Promise<ScheduledTaskPreconditionOutcome | void>,
): void {
  executeCallback = cb;
}

/**
 * 连续失败告警回调：某个任务连续失败达到阈值（且本串尚未告警过）时触发一次，
 * daemon 注入「私信任务相关管理员」的投递；成功恢复后水印清零，允许下次再报。
 * 数据层阈值判定在 schedule-store.markRun，本回调只负责投递，纯通知失败
 * 不影响任务状态。
 */
export type ScheduleFailureAlert = (task: ScheduledTask, consecutiveFailures: number, lastError: string | undefined) => void;
let failureAlert: ScheduleFailureAlert | null = null;
export function setScheduleFailureAlert(cb: ScheduleFailureAlert | null): void {
  failureAlert = cb;
}

/**
 * Whether a turn of this task is still inside a model session (accepted by a
 * live worker, not yet at its terminal). A run is settled here once its
 * dispatch returns, which for a live session is about two seconds after the
 * prompt was handed to the worker queue — the model may not have started it.
 * Message triggers ask this as well, so a burst waits in the task's single
 * queue slot instead of stacking prompts in the session (a paused task's
 * run-once permit follows the newest run, so an older stacked prompt would be
 * refused at its write and never reach the model).
 */
export type ScheduledTurnOpenProbe = (task: ScheduledTask) => boolean;
let turnOpenProbe: ScheduledTurnOpenProbe | null = null;
export function setScheduledTurnOpenProbe(cb: ScheduledTurnOpenProbe | null): void {
  turnOpenProbe = cb;
}

function taskTurnStillOpen(task: ScheduledTask): boolean {
  if (!turnOpenProbe) return false;
  try {
    return turnOpenProbe(task);
  } catch (err) {
    logger.warn(`[scheduler] Turn-open check failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export type ParkedRunCancellationHandler = (task: ScheduledTask, runId: string) => void;
let parkedRunCancellationHandler: ParkedRunCancellationHandler | null = null;
export function setParkedRunCancellationHandler(cb: ParkedRunCancellationHandler | null): void {
  parkedRunCancellationHandler = cb;
}

function notifyParkedRunCancelled(task: ScheduledTask, runId: string): void {
  if (!parkedRunCancellationHandler) return;
  try {
    parkedRunCancellationHandler(task, runId);
  } catch (error) {
    logger.warn(`[scheduler] Parked-run cancellation failed for ${task.id}/${runId}: ${String(error)}`);
  }
}

function emitFailureAlertIfNeeded(
  task: ScheduledTask,
  result: { crossedFailureThreshold?: boolean; consecutiveFailures?: number },
): void {
  if (!result.crossedFailureThreshold || !failureAlert) return;
  try {
    failureAlert(task, result.consecutiveFailures ?? scheduleStore.SCHEDULE_FAILURE_ALERT_THRESHOLD, task.lastError);
  } catch (err) {
    logger.warn(`[scheduler] failure alert delivery failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function setScheduleNotifier(
  notifier: ((task: ScheduledTask, event: ScheduleNotifyEvent) => Promise<void> | void) | null,
): void {
  scheduleNotifier = notifier;
}

/** Deliver the owner notifications a settlement earned (before → current).
 *  A failure streak is notified once per streak: the marker is persisted only
 *  after delivery succeeded, so a dropped notification (transport disabled,
 *  send error) is retried by the next failing settlement instead of being
 *  silenced for the rest of the streak. */
function notifyAfterSettle(before: ScheduledTask | undefined, id: string): void {
  if (!before) return;
  if (!scheduleNotifier) return;
  const after = runtimeTask(id, before.larkAppId);
  if (!after) return;
  const events = scheduleNotificationsFor(before, after);
  if (events.length === 0) return;
  void (async () => {
    for (const event of events) {
      try {
        await scheduleNotifier?.(after, event);
      } catch (error) {
        logger.warn(
          `[scheduler] ${event} notification for task ${id} failed: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        // Not delivered: leave the streak unmarked so a later settlement retries.
        continue;
      }
      if (event === 'failing') {
        mutateRuntimeTask(id, current => current.runStats
          ? { ...current, runStats: { ...current.runStats, failingNotifiedAt: new Date().toISOString() } }
          : undefined, before.larkAppId);
      }
    }
  })();
}

function createExecutionContext(
  trigger: ScheduleExecutionContext['trigger'],
  startedAt = new Date().toISOString(),
): ScheduleExecutionContext {
  return { runId: randomUUID(), trigger, startedAt };
}

function cleanupRemovedTaskPrecondition(task: ScheduledTask): void {
  const appId = task.larkAppId ?? scheduleStore.getScheduleScope();
  if (!appId) return;
  try {
    removeSchedulePrecondition(appId, task.id);
  } catch (error) {
    logger.warn(
      `[scheduler] Failed to remove protected precondition for deleted task ${task.id}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function cleanupRemovedTaskRunLogs(task: ScheduledTask): void {
  const appId = task.larkAppId ?? scheduleStore.getScheduleScope();
  if (!appId) return;
  try {
    removeScheduleRunLogs(task.id, appId);
  } catch (error) {
    logger.warn(
      `[scheduler] Failed to remove execution logs for deleted task ${task.id}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

let removedObserver: ((task: ScheduledTask) => void) | undefined;

/** Registers the one observer told about every removed task, including tasks a finished run removed. */
export function setScheduleRemovedObserver(observer: typeof removedObserver): void { removedObserver = observer; }

function cleanupRemovedTaskSidecars(task: ScheduledTask): void {
  cleanupRemovedTaskPrecondition(task);
  cleanupRemovedTaskRunLogs(task);
  try {
    removedObserver?.(task);
  } catch (error) {
    logger.warn(`[scheduler] removal observer failed for task ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function cleanupIfTaskWasAutoRemoved(task: ScheduledTask): void {
  if (!runtimeTask(task.id, task.larkAppId)) cleanupRemovedTaskSidecars(task);
}

function markRuntimeSkipped(
  id: string,
  nextRunAt: string | undefined,
  runId: string,
  appId?: string,
  operatorCancel = false,
): void {
  const before = runtimeTask(id, appId);
  if (!authorityStore) {
    scheduleStore.markSkipped(id, nextRunAt, runId, { operatorCancel });
  } else {
    mutateRuntimeTask(id, task => {
      if (task.lastRunId !== runId) return;
      const skipped = { ...task, lastRunAt: new Date().toISOString(), lastStatus: 'skipped' as const,
        lastError: undefined, lastDeliveryError: undefined,
        // Terminal settlement: a parked run never survives a skip.
        deferredRun: undefined,
        runStats: recordRunOutcome(task.runStats, 'skipped'),
        ...(task.parsed.kind === 'once' ? { nextRunAt } : {}) };
      return operatorCancel ? releaseUntilDoneFinalRun(skipped, runId) : settleUntilDoneSkip(skipped, runId, Date.now());
    }, appId);
  }
  if (before) publishDurableSettlement(before, runId, 'skipped');
  notifyAfterSettle(before, id);
}

/** Record a calendar block (non-working day / explicit skip) for a claimed run.
 * Must write the authoritative SQLite row when the store is installed, exactly
 * like markRuntimeSkipped — otherwise the run stays latched as `running` and
 * the lastRunId guard blocks every future claim. A calendar `error` counts as
 * a failed ledger run and crosses the same shared failure counter, so it can
 * trigger the admin alert too (deliberately more consistent — same threshold,
 * one streak, one fact source). */
function publishDurableCalendarSettlement(before: ScheduledTask | undefined, runId: string): void {
  if (!before || !durableScheduleGate) return;
  if (isUntilDoneFinalRun(before, runId)) {
    // Calendar admission happened before the model and consumed no closing run.
    mutateRuntimeTask(before.id, current => releaseUntilDoneFinalRun(current, runId));
    publishDurableUnadmittedClaim(before, runId);
  } else {
    publishDurableSettlement(before, runId, 'skipped');
  }
}

function markRuntimeCalendarBlocked(
  id: string,
  check: NonNullable<ScheduledTask['lastCalendarCheck']>,
  runId: string,
): { crossedFailureThreshold?: boolean; consecutiveFailures?: number } {
  const before = runtimeTask(id);
  if (!authorityStore) {
    const result = scheduleStore.markCalendarBlocked(id, check, runId);
    publishDurableCalendarSettlement(before, runId);
    notifyAfterSettle(before, id);
    return result;
  }
  let result: { crossedFailureThreshold?: boolean; consecutiveFailures?: number } = {};
  mutateRuntimeTask(id, task => {
    if (task.lastRunId !== runId) return;
    if (check.status !== 'error') {
      return {
        ...task,
        lastStatus: 'skipped',
        lastCalendarCheck: check,
        lastError: undefined,
        lastDeliveryError: undefined,
        // Terminal settlement: a parked run never survives a calendar skip.
        deferredRun: undefined,
        runStats: recordRunOutcome(task.runStats, 'skipped'),
      };
    }
    const tracking = scheduleStore.nextFailureTracking(task.runStats, false);
    result = {
      crossedFailureThreshold: tracking.crossedFailureThreshold,
      consecutiveFailures: tracking.consecutiveFailures,
    };
    return {
      ...task,
      lastStatus: 'error',
      lastCalendarCheck: check,
      lastError: check.reason,
      lastDeliveryError: undefined,
      // Terminal settlement: a parked run never survives a calendar error.
      deferredRun: undefined,
      failureAlertSent: (task.failureAlertSent === true || tracking.crossedFailureThreshold) ? true : undefined,
      runStats: tracking.runStats,
    };
  });
  publishDurableCalendarSettlement(before, runId);
  // A calendar `error` counts as a failed run in the ledger; it must earn the
  // same failing notification a dispatch failure would.
  notifyAfterSettle(before, id);
  return result;
}

/** Persist a passing calendar observation. Under the authority store this must
 * reach SQLite; the JSON projection alone is rebuilt and never read by tick. */
function recordRuntimeCalendarCheck(
  id: string,
  check: NonNullable<ScheduledTask['lastCalendarCheck']>,
): void {
  if (!authorityStore) {
    scheduleStore.updateTask(id, { lastCalendarCheck: check });
    return;
  }
  mutateRuntimeTask(id, task => ({ ...task, lastCalendarCheck: check }));
}

/** A late callback for a terminal occurrence is only a duplicate transport
 * event. It must never revive deferred state or account the same run twice. */
function runHasTerminalOutcome(task: ScheduledTask | undefined, runId: string): boolean {
  return task?.lastRunId === runId
    && (task.lastStatus === 'ok' || task.lastStatus === 'error' || task.lastStatus === 'skipped');
}

function runOutcomeStale(task: ScheduledTask | undefined, runId: string): boolean {
  return !task || task.lastRunId !== runId || runHasTerminalOutcome(task, runId);
}

function markRuntimeRun(
  id: string,
  success: boolean,
  error?: string,
  deliveryError?: string,
  runId?: string,
  options: { settleParked?: boolean; appId?: string; nativePendingLog?: ScheduleRunLogEntry } = {},
): { crossedFailureThreshold?: boolean; consecutiveFailures?: number } {
  const before = runtimeTask(id, options.appId);
  if (!authorityStore) {
    const result = scheduleStore.markRun(id, success, error, deliveryError, runId, {
      ...options,
      retainRepeatTerminal: !!durableScheduleGate,
    }) ?? {};
    if (before) publishDurableSettlement(before, runId, success ? 'ok' : 'error');
    notifyAfterSettle(before, id);
    return result;
  }
  if (!before) return {};
  let result: { crossedFailureThreshold?: boolean; consecutiveFailures?: number } = {};
  mutateRuntimeTask(id, task => {
    if (runId !== undefined && task.lastRunId !== runId) return;
    if (runId !== undefined && runHasTerminalOutcome(task, runId)) return;
    const deferred = task.deferredRun;
    if (!success && !options.settleParked && runId !== undefined && deferred?.runId === runId && deferredRunHasUnsettledTargets(deferred)) {
      // The run is still owed targets (waiting / dispatching / ambiguous). A
      // failed retry attempt must not settle it: keep the parked identity and
      // retry clock, record no run outcome and consume no repeat/once. An
      // ambiguous target in particular must never take the still-waiting
      // targets' ownership down with it.
      return {
        ...task,
        lastStatus: 'deferred',
        lastError: error,
        deferredRun: {
          ...deferred,
          retryAt: new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
        },
      };
    }
    const repeat = task.repeat ? { ...task.repeat, completed: (task.repeat.completed ?? 0) + 1 } : undefined;
    const finiteComplete = !!repeat && repeat.times !== null && repeat.times !== undefined
      && repeat.times > 0 && repeat.completed >= repeat.times;
    const deliveryState = task.deliveryFailureState;
    const deliveryAlreadyCounted = !!deliveryState && deliveryState.runId === runId && deliveryState.counted;
    const tracking = !success && deliveryAlreadyCounted
      ? { runStats: task.runStats!, consecutiveFailures: task.runStats?.consecutiveFailures ?? 0, crossedFailureThreshold: false }
      : scheduleStore.nextFailureTracking(task.runStats, success);
    result = {
      crossedFailureThreshold: tracking.crossedFailureThreshold,
      consecutiveFailures: tracking.consecutiveFailures,
    };
    // A person paused this task while the run was in flight. The run must not
    // consume it as a completed one-shot: the manual marker has to survive into
    // settleUntilDoneRun, which keeps the task paused instead of resurrecting it.
    const manualPauseInFlight = task.enabled === false && task.disabledReason === 'manual';
    const consumedByRun = (finiteComplete || task.parsed.kind === 'once') && !manualPauseInFlight;
    const settled: ScheduledTask = {
      ...task,
      // A gateway ACK may arrive across a DST transition. Keep the claim
      // time that produced nextRunAt, consistent with the run's startedAt.
      lastRunAt: task.nativeGroupRevision && task.lastRunAt ? task.lastRunAt : new Date().toISOString(),
      lastStatus: success ? 'ok' : 'error',
      lastError: success ? undefined : error,
      lastDeliveryError: deliveryError ?? (deliveryAlreadyCounted ? task.lastDeliveryError : undefined),
      deliveryFailureState: !success && deliveryState && deliveryState.runId === runId
        ? { ...deliveryState, counted: false, previousStatus: 'error', previousError: error }
        : deliveryState,
      // 管理员 DM 水印（#2334 语义保留）：落盘即记账，投递为 fire-and-forget；
      // owner 侧的 failingNotifiedAt 在 runStats 内、投递成功才写，两者不合并。
      failureAlertSent: success
        ? undefined
        : (task.failureAlertSent === true || tracking.crossedFailureThreshold) ? true : undefined,
      repeat,
      runStats: tracking.runStats,
      // Terminal settlement: the parked run (if any) has now finished. Keeping
      // `deferredRun` here would let the retry clock re-claim the same runId and
      // account a second execution/repeat for one logical run.
      deferredRun: undefined,
      ...(consumedByRun ? { enabled: false, disabledReason: 'once_completed', nextRunAt: undefined } : {}),
    };
    // Both stores were unavailable during cleanup. Merge this exact receipt
    // into the live row in the same transaction as the retried settlement.
    const receipt = options.nativePendingLog;
    if (task.nativeGroupRevision && receipt && receipt.taskId === id && receipt.id === runId) {
      settled.nativePendingLogs = retainedNativeScheduleLogs(task, receipt);
    }
    // Until-done tasks are not consumed by a run (one-shot or failed): they
    // stay until marked done or their deadline's closing run is dispatched.
    return settleUntilDoneRun(settled, { success, runId, nowMs: Date.now() });
  }, options.appId);
  publishDurableSettlement(before, runId, success ? 'ok' : 'error');
  notifyAfterSettle(before, id);
  return result;
}

function appendAcceptedRunLogOnce(
  task: ScheduledTask,
  context: ScheduleExecutionContext,
  deferred: ScheduledTask['deferredRun'],
): void {
  const scope = task.larkAppId ?? scheduleStore.getScheduleScope();
  if (!scope) return;
  try {
    // The daemon callback logs ordinary completions before this settlement.
    // The tick fast path reaches the same settlement without that callback.
    // Reading the retained ids makes both paths exactly-once, including a
    // restart after a successful log append but before the task-state write.
    const alreadyLogged = queryScheduleRunLogs(task.id, { limit: 100 }, scope).logs
      .some(entry => entry.id === context.runId);
    if (alreadyLogged) return;
    const acceptedChatIds = Object.keys(deferred?.acceptedTargets ?? {});
    const deliveryFailure = task.lastRunId === context.runId
      && task.deliveryFailureRunId === context.runId
      && task.deliveryFailureState?.runId === context.runId
      ? task.deliveryFailureState : undefined;
    const failedTargets = deliveryFailure?.targets ?? {};
    const targetChatIds = [...new Set([...acceptedChatIds, ...Object.keys(failedTargets).filter(id => id !== '__single')])];
    const dispatchedTargets = targetChatIds.length > 1 || Object.keys(failedTargets).some(id => id !== '__single')
      ? targetChatIds.map(chatId => ({ chatId, outcome: 'model_dispatched' as const }))
      : undefined;
    const targetResults = dispatchedTargets?.map(target => failedTargets[target.chatId]
      ? { chatId: target.chatId, outcome: 'error' as const, error: failedTargets[target.chatId] }
      : target);
    const outcome = deliveryFailure ? 'error' as const : 'model_dispatched' as const;
    const startedAt = deferred?.since ?? context.startedAt;
    const finishedAt = new Date().toISOString();
    appendScheduleRunLog({
      id: context.runId,
      taskId: task.id,
      trigger: context.trigger,
      sessions: safeCollectScheduleRunSessions(task.id, context.runId, scope, () => listSessions()),
      outcome,
      precondition: deferred?.precondition ?? 'not_checked',
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
      additionalPrompt: !!deferred?.additionalPrompt,
      calendarCheck: task.lastCalendarCheck,
      ...(deliveryFailure ? {
        errorCode: task.lastDeliveryErrorCode ?? 'schedule_send_rejected',
        error: task.lastDeliveryError,
        deliveryFailureBaseline: { outcome: 'model_dispatched' as const, ...(dispatchedTargets ? { targetResults: dispatchedTargets } : {}) },
      } : {}),
      ...(targetResults ? { targetResults } : {}),
    }, scope);
  } catch (error) {
    logger.warn(`[scheduler] Accepted run log unavailable for ${task.id}/${context.runId}: ${String(error)}`);
  }
}

function recordDispatchOutcome(
  task: ScheduledTask,
  context: ScheduleExecutionContext,
  outcome: ScheduledTaskPreconditionOutcome | void,
): void {
  const current = runtimeTask(task.id);
  if (!current) return;
  // A late result from a superseded run must not settle (or announce) the run
  // that currently owns the task. The deferred retry path keeps the same runId,
  // so this only drops outcomes from genuinely older runs. A row without a
  // recorded run id cannot prove supersession, so it is settled as before.
  if (current?.lastRunId && current.lastRunId !== context.runId) return;
  // `deferred` is a waiting state, not an outcome: the daemon already parked
  // the run and will re-claim it once the runtime handoff clears. Never record
  // success, a run-log terminal state, or repeat/once completion here.
  if (outcome === 'deferred') return;
  if (current?.lastRunId === context.runId && current.deliveryFailureRunId === context.runId
    && !runHasTerminalOutcome(current, context.runId)) {
    // A deferred run has no earlier daemon execution row: materialize the
    // terminal delivery-failure row before clearing its parked state.
    if (current.deferredRun) appendAcceptedRunLogOnce(current, context, current.deferredRun);
    mutateRuntimeTask(task.id, value => {
      if (value.lastRunId !== context.runId) return;
      const repeat = value.repeat ? { ...value.repeat, completed: (value.repeat.completed ?? 0) + 1 } : undefined;
      const finiteComplete = !!repeat && repeat.times != null && repeat.times > 0 && repeat.completed >= repeat.times;
      const paused = value.enabled === false && value.disabledReason === 'manual';
      const dispatched = { ...value, repeat,
        lastStatus: 'error' as const,
        // This dispatch settled the logical run; a parked retry must not replay it.
        deferredRun: undefined,
        deliveryFailureState: value.deliveryFailureState
          ? { ...value.deliveryFailureState, previousStatus: 'ok' as const, previousConsecutiveFailures: 0 }
          : undefined,
        runStats: { ...value.runStats!, dispatched: (value.runStats?.dispatched ?? 0) + 1 },
        ...((value.parsed.kind === 'once' || finiteComplete) && !paused
          ? { enabled: false, disabledReason: 'once_completed' as const, nextRunAt: undefined } : {}) };
      // Dispatch succeeded; delivery observation must not start another closing
      // run or change the planned retry/cadence.
      return settleUntilDoneRun(dispatched, { success: true, runId: context.runId, nowMs: Date.now() });
    });
    publishDurableSettlement(current, context.runId, 'error');
    dashboardEventBus.publish({ type: 'schedule.fired', body: {
      id: task.id, runAt: Date.now(), status: 'error', error: current.lastDeliveryError } });
    emitScheduleFiredHook(task, 'error', current.lastDeliveryError, context.runId);
    return;
  }
  if (runHasTerminalOutcome(current, context.runId)) return;
  // A success callback is not an acceptance fact: fork return only means the
  // worker process was started. Settle only once every target's exact turn has
  // been proven accepted by the worker; otherwise keep the run parked so no
  // success log/notification/once-repeat accounting happens early. Skips are
  // terminal and do not dispatch, so they are not gated here.
  if (outcome !== 'skipped'
    && current?.deferredRun
    && !deferredRunFullyAccepted(current.deferredRun)) return;
  const status = outcome === 'skipped' ? 'skipped' : 'ok';
  if (status === 'skipped') {
    let nextRunAt: string | undefined;
    if (task.parsed.kind === 'once') {
      // Keep a one-shot eligible after a skipped check, including runNow,
      // which clears nextRunAt before dispatch. Do not bring a future plan forward.
      const scheduledAt = task.nextRunAt ?? task.parsed.runAt;
      const retryAt = Date.now() + TICK_INTERVAL_MS;
      nextRunAt = new Date(scheduledAt ? Math.max(retryAt, Date.parse(scheduledAt)) : retryAt).toISOString();
    }
    markRuntimeSkipped(task.id, nextRunAt, context.runId);
  } else {
    markRuntimeRun(task.id, true, undefined, undefined, context.runId, { nativePendingLog: context.nativePendingLog });
    // Ordinary daemon callbacks own their execution row. Only an accepted
    // parked run needs the tick fast path to materialize that row here.
    if (current?.deferredRun) appendAcceptedRunLogOnce(task, context, current.deferredRun);
    cleanupIfTaskWasAutoRemoved(task);
  }
  dashboardEventBus.publish({
    type: 'schedule.fired',
    body: { id: task.id, runAt: Date.now(), status },
  });
  emitScheduleFiredHook(task, status, undefined, context.runId);
}

// ─── Deferred runs (managed-runtime handoff) ────────────────────────────────
//
// A deferred run is NOT a run-log outcome and never carries `finishedAt`. It
// keeps the claimed run identity (runId, per-target turn ids, effective extra
// prompt) in task runtime state so a retry re-enters the same logical run. The
// scheduler owns these mutations so both the legacy JSON projection and the
// authority SQLite row are updated consistently.

export interface DeferredRunParkInput {
  runId: string;
  detail: string;
  additionalPrompt?: string;
  precondition?: 'none' | 'disabled' | 'passed';
  /** Target chat ids with their current ownership state. A target that was
   *  already dispatched is kept as `dispatched` and must never be replayed;
   *  `held` means a worker owns it and is waiting in its start gate. */
  targets: Record<string, ScheduleDeferredTargetState>;
  /** Exact turns already owned by a worker at the start gate. */
  heldTargets?: Record<string, string>;
  /** Exact turns already accepted by their worker. */
  acceptedTargets?: Record<string, string>;
  targetTurnIds?: Record<string, string>;
}

/** Execution inputs a deferred run freezes at admission time. */
const DEFERRED_CONTEXT_KEYS: ReadonlyArray<keyof ScheduledTaskDeferredContext> = [
  'name', 'prompt', 'workingDir', 'chatId', 'chatIds', 'rootMessageId', 'chatType',
  'scope', 'executionPosition', 'topicTitle', 'larkAppId', 'creatorChatId',
  'creatorRootMessageId', 'creatorLarkAppId', 'ownerOpenId', 'ownerUnionId',
  'runAsClaim', 'model', 'reasoningEffort', 'silent', 'deliver', 'followActive', 'resultDelivery',
];

/** Snapshot the execution-relevant fields of the task row. */
export function freezeDeferredContext(task: ScheduledTask): ScheduledTaskDeferredContext {
  const context = {} as ScheduledTaskDeferredContext;
  for (const key of DEFERRED_CONTEXT_KEYS) {
    const value = (task as any)[key];
    if (value === undefined) continue;
    (context as any)[key] = key === 'resultDelivery' ? structuredClone(value) : Array.isArray(value) ? [...value] : value;
  }
  return context;
}

/** Overlay the frozen inputs onto a claimed task so a retry runs exactly what
 *  the original attempt accepted, regardless of edits made while parked. */
function overlayDeferredContext(task: ScheduledTask, context: ScheduledTaskDeferredContext): ScheduledTask {
  const next = { ...task };
  for (const key of DEFERRED_CONTEXT_KEYS) {
    const value = (context as any)[key];
    if (value === undefined) {
      // `name` is mandatory and was not frozen by older parked records. Keep
      // the live value instead of deleting it (which would render the title
      // from an undefined name); new records always carry the frozen name.
      if (key === 'name') continue;
      delete (next as any)[key];
    } else (next as any)[key] = Array.isArray(value) ? [...value] : value;
  }
  return next;
}

/** A parked run may only be settled once every target has actually been
 *  dispatched. Waiting/dispatching targets are still owed; an ambiguous target
 *  needs a human decision and must never be silently dropped with the run. */
export function deferredRunHasUnsettledTargets(deferred: NonNullable<ScheduledTask['deferredRun']> | undefined): boolean {
  if (!deferred) return false;
  return Object.values(deferred.targets).some(state => state !== 'dispatched');
}

/** Every target must be dispatched AND carry the worker's acceptance fact for
 *  its exact turn. A missing acceptance (fork return only) is never success. */
function deferredRunFullyAccepted(deferred: NonNullable<ScheduledTask['deferredRun']>): boolean {
  const entries = Object.entries(deferred.targets);
  if (entries.length === 0) return false;
  return entries.every(([chatId, state]) => {
    if (state !== 'dispatched') return false;
    if (deferred.heldTargets?.[chatId]) return false;
    const accepted = deferred.acceptedTargets?.[chatId];
    if (!accepted) return false;
    const turn = deferred.targetTurnIds?.[chatId];
    return turn === undefined || turn === accepted;
  });
}

function skipDeferredRunForOperator(task: ScheduledTask): ScheduledTask {
  return releaseUntilDoneFinalRun({
    ...task,
    lastStatus: 'skipped',
    lastError: undefined,
    lastDeliveryError: undefined,
    deferredRun: undefined,
    runStats: recordRunOutcome(task.runStats, 'skipped'),
  }, task.lastRunId);
}

/** Park the claimed run behind a runtime handoff. Reuses `since` when the same
 *  run defers again. Never touches nextRunAt: the occurrence was consumed by
 *  the original claim. */
export function parkDeferredRun(
  id: string,
  context: ScheduleExecutionContext,
  input: DeferredRunParkInput,
): boolean {
  let parked = false;
  mutateRuntimeTask(id, task => {
    if (task.lastRunId !== context.runId) return;
    if (runHasTerminalOutcome(task, context.runId)) return;
    const manualAdmission = task.manualRunRequested === true
      || task.manualRunAuthorization?.runId === context.runId;
    if ((!task.enabled && !manualAdmission)
      || (!!task.untilDone && task.untilDone.status !== 'open')) {
      return skipDeferredRunForOperator(task);
    }
    const existing = task.deferredRun?.runId === context.runId ? task.deferredRun : undefined;
    parked = true;
    // A retry reports the current state of every target, but a turn id is a
    // durable identity: keep the one already persisted for a target the retry
    // did not mention instead of minting a replacement.
    const targetTurnIds: Record<string, string> = {
      ...(existing?.targetTurnIds ?? {}),
      ...(input.targetTurnIds ?? {}),
    };
    for (const chatId of Object.keys(targetTurnIds)) {
      if (!(chatId in input.targets)) delete targetTurnIds[chatId];
    }
    // Ownership bookkeeping survives a re-park, and an ACCEPTED exact turn is
    // monotonic: a caller that captured `parked` before an await cannot restore
    // `held`/`waiting` over an acceptance that landed while it awaited. Input
    // ownership claims are advisory and only count when their turn matches the
    // durable turn id for that chat.
    const heldTargets: Record<string, string> = { ...(existing?.heldTargets ?? {}) };
    const acceptedTargets: Record<string, string> = { ...(existing?.acceptedTargets ?? {}) };
    for (const [chatId, turnId] of Object.entries(input.heldTargets ?? {})) {
      if (targetTurnIds[chatId] === turnId) heldTargets[chatId] = turnId;
    }
    for (const [chatId, turnId] of Object.entries(input.acceptedTargets ?? {})) {
      if (targetTurnIds[chatId] === turnId) acceptedTargets[chatId] = turnId;
    }
    for (const chatId of Object.keys(heldTargets)) {
      if (!(chatId in input.targets)) delete heldTargets[chatId];
    }
    for (const chatId of Object.keys(acceptedTargets)) {
      if (!(chatId in input.targets)) delete acceptedTargets[chatId];
    }
    const targets: Record<string, ScheduleDeferredTargetState> = { ...input.targets };
    for (const [chatId, turnId] of Object.entries(acceptedTargets)) {
      if (targetTurnIds[chatId] === turnId) {
        targets[chatId] = 'dispatched';
        delete heldTargets[chatId];
      } else {
        // An acceptance for a different turn says nothing about this one.
        delete acceptedTargets[chatId];
      }
    }
    return {
      ...task,
      lastStatus: 'deferred',
      deferredRun: {
        runId: context.runId,
        since: existing?.since ?? new Date().toISOString(),
        reason: 'traex_runtime',
        detail: input.detail || existing?.detail || 'managed TRAE runtime handoff',
        ...(input.additionalPrompt ?? existing?.additionalPrompt
          ? { additionalPrompt: input.additionalPrompt ?? existing?.additionalPrompt } : {}),
        ...(input.precondition ?? existing?.precondition
          ? { precondition: input.precondition ?? existing?.precondition } : {}),
        retryAt: new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
        targets,
        ...(Object.keys(heldTargets).length > 0 ? { heldTargets } : {}),
        ...(Object.keys(acceptedTargets).length > 0 ? { acceptedTargets } : {}),
        ...(Object.keys(targetTurnIds).length > 0 ? { targetTurnIds } : {}),
        // Freeze once: an edit made while parked must not change the prompt or
        // routing the remaining targets were admitted for.
        context: existing?.context ?? freezeDeferredContext(task),
      },
    };
  });
  if (parked) {
    const parkedTask = runtimeTask(id);
    dashboardEventBus.publish({
      type: 'schedule.updated',
      body: { id, patch: { lastStatus: 'deferred', deferredRun: parkedTask?.deferredRun } },
    });
  }
  return parked;
}

/** A parked run must not wait forever behind a runtime handoff. Past this bound
 *  it settles as one failed run instead of silently never firing. */
export const TRAEX_DEFERRED_RUN_TIMEOUT_MS = 30 * 60_000;

/**
 * Terminally settle a parked run that can no longer progress (ambiguous target,
 * worker exit, or the handoff timeout).
 *
 * One exit for every stuck case: clear the parked identity so `markRuntimeRun`
 * cannot re-park it, record the failed run once (failure accounting + at most
 * one alert), write one run-log error, and publish one fired event. The next
 * occurrence is already armed by the original claim; one-shots are disabled by
 * `markRuntimeRun`. A second call for the same run is a no-op.
 */
export function settleParkedRunOnce(
  id: string,
  runId: string,
  reason: string,
  appId?: string,
  log: {
    trigger?: ScheduleExecutionContext['trigger'];
    errorCode?: string;
    targetResults?: ScheduleRunTargetResult[];
  } = {},
): boolean {
  const before = runtimeTask(id, appId);
  const deferred = before?.deferredRun;
  if (!before || !deferred || deferred.runId !== runId) return false;
  // Clear the parked identity and record the terminal outcome in ONE task
  // write. A crash between two separate writes would otherwise leave
  // `lastStatus=deferred` without a deferredRun, which no restart exit owns.
  const result = markRuntimeRun(id, false, reason, undefined, runId, { settleParked: true, appId });
  const settled = runtimeTask(id, appId);
  // A concurrent newer run (or a failed conditional mutation) owns no external
  // settlement effects here. The exact-run check above and markRuntimeRun's
  // guard make this a no-op rather than emitting a false failure for it.
  if (settled && (settled.lastRunId !== runId || settled.deferredRun?.runId === runId)) return false;
  notifyParkedRunCancelled(before, runId);
  if (!settled) return true;
  if (result.crossedFailureThreshold) {
    emitFailureAlertIfNeeded(settled, result);
  } else if (failureAlert && settled.failureAlertSent !== true) {
    // A stuck run is an operational fault on its own: alert once even before
    // the normal consecutive-failure streak reaches its threshold. The same
    // watermark keeps the alert single-shot for this streak.
    try {
      failureAlert(settled, result.consecutiveFailures ?? 1, reason);
      mutateRuntimeTask(id, task => ({ ...task, failureAlertSent: true }), appId);
    } catch (error) {
      logger.warn(`[scheduler] Deferred-run failure alert failed for ${id}: ${String(error)}`);
    }
  }
  const scope = settled.larkAppId ?? appId ?? scheduleStore.getScheduleScope();
  const targetResults = log.targetResults ?? (() => {
    const chatIds = Object.keys(deferred.targetTurnIds ?? {});
    if (chatIds.length === 0) return undefined;
    return chatIds.map(chatId => deferred.acceptedTargets?.[chatId]
      ? { chatId, outcome: 'model_dispatched' as const }
      : { chatId, outcome: deferred.targets[chatId] === 'ambiguous' ? 'error' as const : 'deferred' as const });
  })();
  if (scope) {
    try {
      appendScheduleRunLog({
        id: runId,
        taskId: id,
        trigger: log.trigger ?? 'scheduler',
        sessions: safeCollectScheduleRunSessions(id, runId, scope, () => listSessions()),
        outcome: 'error',
        precondition: deferred.precondition ?? 'not_checked',
        startedAt: deferred.since,
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - Date.parse(deferred.since)),
        additionalPrompt: !!deferred.additionalPrompt,
        errorCode: log.errorCode ?? 'deferred_unsettled',
        error: reason,
        ...(targetResults ? { targetResults } : {}),
      }, scope);
    } catch (error) {
      logger.warn(`[scheduler] Deferred run log unavailable for ${id}: ${String(error)}`);
    }
  }
  dashboardEventBus.publish({
    type: 'schedule.fired',
    body: { id, runAt: Date.now(), status: 'error', error: reason },
  });
  emitScheduleFiredHook(settled, 'error', reason, runId);
  return true;
}

/**
 * Operator cancellation is not an operational failure. Settle the exact parked
 * run before closing its worker so the resulting exit cannot turn a deliberate
 * pause/delete/done into a failed occurrence. Fully accepted work still earns
 * its normal successful settlement; unaccepted work is skipped without repeat
 * consumption or a failure alert. Cancellation always reaches the daemon, even
 * when a projection write fails.
 */
function cancelParkedRunForOperator(task: ScheduledTask, runId: string): void {
  const acceptedBeforeCancellation = task.deferredRun?.runId === runId
    && deferredRunFullyAccepted(task.deferredRun);
  try {
    const current = runtimeTask(task.id, task.larkAppId);
    const deferred = current?.deferredRun;
    if (!current || !deferred || deferred.runId !== runId) return;
    if (deferredRunFullyAccepted(deferred)) {
      recordDispatchOutcome(current, {
        runId,
        trigger: 'dashboard',
        startedAt: deferred.since,
      }, 'executed');
    } else {
      markRuntimeSkipped(task.id, current.nextRunAt, runId, task.larkAppId, true);
    }
  } finally {
    if (!acceptedBeforeCancellation) notifyParkedRunCancelled(task, runId);
  }
}

/** Persist `dispatching` immediately before the target's IPC send. A crash in
 *  this state becomes `ambiguous` on restart (never auto-replayed).
 *
 *  This is also the first external effect of a fresh run: there is no parked
 *  record yet, so the marker must create the full deferred run (targets, frozen
 *  execution context, retry clock) in the same write. Returning false means the
 *  write did not land and the caller MUST NOT send. */
export function markDeferredTargetDispatching(
  id: string,
  runId: string,
  chatId: string,
  turnId: string,
  appId?: string,
  details: {
    additionalPrompt?: string;
    precondition?: 'none' | 'disabled' | 'passed';
    /** Non-TRAE targets already accepted earlier in this same run. Their exact
     * turn ids must survive a later TRAE target's dispatch error/retry. */
    acceptedTargets?: Record<string, string>;
    targetTurnIds?: Record<string, string>;
  } = {},
): boolean {
  let changed = false;
  try {
    mutateRuntimeTask(id, task => {
      if (task.lastRunId !== runId) return;
      if ((task.lastStatus !== 'running' && task.lastStatus !== 'deferred')
        || runHasTerminalOutcome(task, runId)) return;
      const manualAdmission = task.manualRunRequested === true
        || task.manualRunAuthorization?.runId === runId;
      if ((!task.enabled && !manualAdmission)
        || (!!task.untilDone && task.untilDone.status !== 'open')) {
        return skipDeferredRunForOperator(task);
      }
      const existing = task.deferredRun?.runId === runId ? task.deferredRun : undefined;
      const targets: Record<string, ScheduleDeferredTargetState> = existing
        ? { ...existing.targets }
        : Object.fromEntries(
            scheduleStore.effectiveScheduleChatIds(task).map(cid => [cid, 'waiting' as const]),
          );
      if (!(chatId in targets)) return;
      if (targets[chatId] === 'dispatched' || targets[chatId] === 'ambiguous') return;
      if (existing?.acceptedTargets?.[chatId] === turnId) return;
      targets[chatId] = 'dispatching';
      changed = true;
      const targetTurnIds = { ...(details.targetTurnIds ?? {}), ...(existing?.targetTurnIds ?? {}), [chatId]: turnId };
      const acceptedTargets = { ...(details.acceptedTargets ?? {}), ...(existing?.acceptedTargets ?? {}) };
      for (const [cid, acceptedTurnId] of Object.entries(acceptedTargets)) {
        if (targetTurnIds[cid] === acceptedTurnId) targets[cid] = 'dispatched';
      }
      return {
        ...task,
        deferredRun: {
          runId,
          since: existing?.since ?? new Date().toISOString(),
          reason: 'traex_runtime',
          detail: existing?.detail ?? 'managed TRAE runtime handoff',
          ...(details.additionalPrompt ?? existing?.additionalPrompt
            ? { additionalPrompt: details.additionalPrompt ?? existing?.additionalPrompt } : {}),
          ...(details.precondition ?? existing?.precondition
            ? { precondition: details.precondition ?? existing?.precondition } : {}),
          retryAt: existing?.retryAt ?? new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
          targets,
          ...(existing?.heldTargets && Object.keys(existing.heldTargets).length > 0
            ? { heldTargets: existing.heldTargets }
            : {}),
          ...(Object.keys(acceptedTargets).length > 0
            ? { acceptedTargets }
            : {}),
          targetTurnIds,
          context: existing?.context ?? freezeDeferredContext(task),
        },
      };
    }, appId);
  } catch (error) {
    logger.warn(`[scheduler] failed to persist deferred dispatching for ${id}/${chatId}: ${error}`);
    return false;
  }
  return changed;
}

/** Only the synchronous pre-send failure path can prove there was no IPC.
 * Keep the frozen run and its turn ID, including all other targets' receipts. */
export function releaseUnsentDeferredTarget(
  id: string, runId: string, chatId: string, turnId: string, appId: string,
): boolean {
  let released = false;
  mutateRuntimeTask(id, task => {
    const run = task.deferredRun;
    if (runOutcomeStale(task, runId) || run?.runId !== runId
      || run.targets[chatId] !== 'dispatching' || run.targetTurnIds?.[chatId] !== turnId
      || run.heldTargets?.[chatId] || run.acceptedTargets?.[chatId]) return;
    released = true;
    return {
      ...task,
      deferredRun: {
        ...run, targets: { ...run.targets, [chatId]: 'waiting' },
        retryAt: new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
      },
    };
  }, appId);
  return released;
}

/** Record that a target's input was handed to a worker (fork/queue ownership)
 *  but not yet accepted. It must not settle or be re-dispatched. */
export function markDeferredTargetHeld(
  id: string,
  runId: string,
  chatId: string,
  turnId: string,
  appId?: string,
): boolean {
  return mutateDeferredTarget(id, runId, appId, deferred => {
    if (deferred.targetTurnIds?.[chatId] !== turnId) return undefined;
    // An exact acceptance is monotonic: a slower fork-accounting callback must
    // not downgrade it back to held.
    if (deferred.acceptedTargets?.[chatId] === turnId) return undefined;
    const state = deferred.targets[chatId];
    if (state !== 'dispatching' && state !== 'dispatched') return undefined;
    return {
      ...deferred,
      targets: { ...deferred.targets, [chatId]: 'held' as const },
      heldTargets: { ...(deferred.heldTargets ?? {}), [chatId]: turnId },
    };
  });
}

/** Record the worker's acceptance fact for the exact turn. This is the only
 *  transition that may later settle a target as success. */
export function markDeferredTargetAccepted(
  id: string,
  runId: string,
  chatId: string,
  turnId: string,
  appId?: string,
): boolean {
  return mutateDeferredTarget(id, runId, appId, deferred => {
    const recordedTurnId = deferred.targetTurnIds?.[chatId];
    if (recordedTurnId !== undefined && recordedTurnId !== turnId) return undefined;
    if (deferred.targets[chatId] === 'ambiguous') return undefined;
    const { [chatId]: _held, ...restHeld } = deferred.heldTargets ?? {};
    void _held;
    return {
      ...deferred,
      targets: { ...deferred.targets, [chatId]: 'dispatched' as const },
      acceptedTargets: { ...(deferred.acceptedTargets ?? {}), [chatId]: turnId },
      targetTurnIds: { ...(deferred.targetTurnIds ?? {}), [chatId]: turnId },
      ...(Object.keys(restHeld).length > 0 ? { heldTargets: restHeld } : { heldTargets: undefined }),
    };
  });
}

/**
 * The worker accepted the exact turn it was holding at the gate. Clear the
 * held marker and record the target as dispatched; the next retry then settles
 * the run exactly once (no second send).
 */
export function noteWorkerRuntimeAccepted(
  id: string,
  runId: string,
  chatId: string,
  turnId: string,
  appId?: string,
): boolean {
  const deferred = runtimeTask(id, appId)?.deferredRun;
  if (deferred?.runId !== runId) return markDeferredTargetAccepted(id, runId, chatId, turnId, appId);
  // The receipt names the session's execution chat, which is not always the
  // target key: a private result task runs in its virtual anchor
  // (`schedule-private:<taskId>`) while its parked target is keyed by the task
  // chat. Filed under the anchor, the acceptance leaves the real target held
  // until the handoff timeout fails a run that actually executed. The exact
  // turn id identifies its one target; a turn no target owns accepts nothing.
  const targetChatId = Object.entries(deferred.targetTurnIds ?? {})
    .find(([, parkedTurnId]) => parkedTurnId === turnId)?.[0];
  if (!targetChatId) return false;
  return markDeferredTargetAccepted(id, runId, targetChatId, turnId, appId);
}

/** Restart recovery: a `dispatching` target may or may not have reached the
 *  worker, so it becomes `ambiguous` and is never replayed automatically. */
export function recoverDeferredRunOnStartup(
  id: string,
  appId?: string,
): boolean {
  return mutateDeferredTarget(id, undefined, appId, deferred => {
    let changed = false;
    const targets = { ...deferred.targets };
    const heldTargets = deferred.heldTargets ? { ...deferred.heldTargets } : undefined;
    const acceptedTargets = deferred.acceptedTargets ? { ...deferred.acceptedTargets } : undefined;
    for (const [chatId, state] of Object.entries(targets)) {
      // An exact acceptance is the strongest fact and survives restart.
      const acceptedTurn = acceptedTargets?.[chatId];
      if (acceptedTurn && deferred.targetTurnIds?.[chatId] === acceptedTurn) {
        if (state !== 'dispatched' || heldTargets?.[chatId] !== undefined) {
          targets[chatId] = 'dispatched';
          if (heldTargets) delete heldTargets[chatId];
          changed = true;
        }
        continue;
      }
      // `dispatching` may or may not have reached the worker. `held` DID reach
      // it, but a daemon restart cannot prove the worker still survives, so
      // neither may be auto-replayed or settled as success. Any target named in
      // `heldTargets` is held regardless of its visible state.
      if (state === 'dispatching' || state === 'held' || heldTargets?.[chatId] !== undefined) {
        targets[chatId] = 'ambiguous';
        if (heldTargets) delete heldTargets[chatId];
        if (acceptedTargets) delete acceptedTargets[chatId];
        changed = true;
      }
    }
    if (!changed) return undefined;
    return {
      ...deferred,
      targets,
      ...(heldTargets && Object.keys(heldTargets).length > 0
        ? { heldTargets }
        : { heldTargets: undefined }),
      ...(acceptedTargets && Object.keys(acceptedTargets).length > 0
        ? { acceptedTargets }
        : { acceptedTargets: undefined }),
      retryAt: new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
    };
  });
}

/** Set (or clear) the earliest retry time for the parked run. */
export function rearmDeferredRun(
  id: string,
  runId: string,
  retryAt: string | undefined,
  appId?: string,
): boolean {
  return mutateDeferredTarget(id, runId, appId, deferred => ({
    ...deferred,
    ...(retryAt ? { retryAt } : { retryAt: undefined }),
  }));
}

function mutateDeferredTarget(
  id: string,
  runId: string | undefined,
  appId: string | undefined,
  mutate: (deferred: NonNullable<ScheduledTask['deferredRun']>) => NonNullable<ScheduledTask['deferredRun']> | undefined,
): boolean {
  let changed = false;
  mutateRuntimeTask(id, task => {
    const deferred = task.deferredRun;
    if (!deferred) return;
    if (runId !== undefined && deferred.runId !== runId) return;
    const next = mutate(deferred);
    if (!next) return;
    changed = true;
    return { ...task, deferredRun: next };
  }, appId);
  return changed;
}

/** Atomically claim the parked run for a retry without advancing nextRunAt. */
export function claimDeferredRunForDispatch(
  id: string,
  runId: string,
  appId?: string,
): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
  if (!authorityStore) {
    return scheduleStore.claimDeferredRun(id, runId, appId);
  }
  let result: { ok: true; task: ScheduledTask } | { ok: false; error: string } =
    { ok: false, error: 'not_deferred' };
  mutateRuntimeTask(id, task => {
    if (runHasTerminalOutcome(task, runId)) {
      result = { ok: false, error: 'not_deferred' };
      return;
    }
    if (task.lastStatus === 'running') {
      result = { ok: false, error: 'already_running' };
      return;
    }
    if (!task.deferredRun) {
      result = { ok: false, error: 'not_deferred' };
      return;
    }
    if (task.deferredRun.runId !== runId) {
      result = { ok: false, error: 'run_mismatch' };
      return;
    }
    const manualRunRequested = task.manualRunRequested;
    const claimed: ScheduledTask = { ...task, lastStatus: 'running', lastRunId: runId };
    delete claimed.manualRunRequested;
    // Re-enter the exact accepted run: overlay the frozen inputs so edits made
    // while parked cannot change this retry's prompt, identity or routing.
    const restored = task.deferredRun.context
      ? overlayDeferredContext(claimed, task.deferredRun.context)
      : claimed;
    result = { ok: true, task: { ...restored, manualRunRequested } };
    // Frozen context is for the OUTBOUND retry only. Persisting it would roll
    // back human edits and erase runtime-materialized roots in the authority row.
    return claimed;
  }, appId);
  return result;
}

/** Correct a dispatched execution, without consuming repeats or scheduling a retry.
 * Returns false once a newer run owns the task: a superseded run is not accounted. */
export function recordDeliveryFailure(id: string, runId: string, error: string, appId: string,
  errorCode = 'schedule_send_rejected', chatId = '__single'): boolean {
  const before = runtimeTask(id, appId);
  if (!before || before.lastRunId !== runId) return false;
  let result: { crossedFailureThreshold?: boolean; consecutiveFailures?: number } = {};
  let current = false;
  let changed = false;
  mutateRuntimeTask(id, task => {
    if (task.lastRunId !== runId) return;
    current = true;
    const prior = task.deliveryFailureState?.runId === runId ? task.deliveryFailureState : undefined;
    if (prior?.targets[chatId] === error && task.lastDeliveryErrorCode === errorCode) return;
    const state = prior ?? { runId, targets: {}, counted: task.lastStatus !== 'error',
      previousStatus: task.lastStatus, previousError: task.lastError,
      previousConsecutiveFailures: task.runStats?.consecutiveFailures ?? 0 };
    const tracking = !prior && state.counted ? scheduleStore.nextFailureTracking(task.runStats, false) : undefined;
    if (tracking) result = tracking;
    changed = true;
    return { ...task, lastStatus: task.lastStatus === 'running' ? 'running'
      : task.lastStatus === 'deferred' ? 'deferred' : 'error',
      lastError: state.previousStatus === 'error' ? state.previousError : error, lastDeliveryError: error,
      lastDeliveryErrorCode: errorCode,
      deliveryFailureRunId: runId, runStats: tracking?.runStats ?? task.runStats,
      deliveryFailureState: { ...state, targets: { ...state.targets, [chatId]: error } },
      failureAlertSent: task.failureAlertSent === true || tracking?.crossedFailureThreshold ? true : undefined };
  }, appId);
  if (!changed) return current;
  emitFailureAlertIfNeeded(runtimeTask(id, appId) ?? before, result);
  dashboardEventBus.publish({ type: 'schedule.updated', body: { id,
    patch: { lastStatus: runtimeTask(id, appId)?.lastStatus, lastError: error, lastDeliveryError: error } } });
  notifyAfterSettle(before, id);
  return true;
}

/** A late receipt corrects only this run and destination; never causes a resend.
 * Returns false once a newer run owns the task, like recordDeliveryFailure. */
export function recordDeliverySuccess(id: string, runId: string, appId: string, chatId = '__single'): boolean {
  let current = false;
  let changed = false;
  mutateRuntimeTask(id, task => {
    if (task.lastRunId !== runId) return;
    current = true;
    const state = task.deliveryFailureState;
    if (state?.runId !== runId || !state.targets[chatId]) return;
    changed = true;
    const targets = { ...state.targets };
    delete targets[chatId];
    if (Object.keys(targets).length) return { ...task, deliveryFailureState: { ...state, targets },
      lastDeliveryError: Object.values(targets)[0],
      lastError: state.previousStatus === 'error' ? state.previousError : Object.values(targets)[0] };
    const status = task.lastStatus === 'running' ? 'running'
      : task.lastStatus === 'deferred' ? 'deferred'
      : state.previousStatus === 'error' ? 'error' : 'ok';
    return { ...task, lastStatus: status, lastError: state.previousError,
      lastDeliveryError: undefined, lastDeliveryErrorCode: undefined,
      deliveryFailureRunId: undefined, deliveryFailureState: undefined,
      runStats: task.runStats ? { ...task.runStats,
        failed: Math.max(0, task.runStats.failed - (state.counted ? 1 : 0)),
        consecutiveFailures: state.counted ? state.previousConsecutiveFailures : task.runStats.consecutiveFailures } : undefined,
      failureAlertSent: state.previousStatus === 'error' ? task.failureAlertSent : undefined };
  }, appId);
  if (changed) {
    const task = runtimeTask(id, appId);
    dashboardEventBus.publish({ type: 'schedule.updated', body: { id,
      patch: { lastStatus: task?.lastStatus, lastError: task?.lastError, lastDeliveryError: task?.lastDeliveryError } } });
  }
  return current;
}

/**
 * Bind the scheduler to a specific bot (larkAppId).  In multi-bot setups every
 * daemon process runs its own scheduler; this filter prevents double-execution
 * by ensuring each task is only handled by the daemon whose bot is actually
 * a member of the task's origin chat.
 *
 * @param larkAppId — this daemon's bot app id
 * @param isPrimary — true only for bot-0; legacy tasks without larkAppId are
 *                    routed here as a compatibility fallback
 */
export function setOwnerFilter(larkAppId: string, isPrimary: boolean): void {
  ownerAppId = larkAppId;
  ownerIsPrimary = isPrimary;
}

function taskBelongsToThisDaemon(task: ScheduledTask): boolean {
  if (ownerAppId === null) return true; // filter not configured — act like legacy (run all)
  if (task.larkAppId) return task.larkAppId === ownerAppId;
  // No larkAppId on task (legacy) — only the primary (bot-0) handles it.
  return ownerIsPrimary;
}

/** Public ownership check — used by dashboard IPC to filter list-by-owner. */
export function belongsToOwner(task: ScheduledTask): boolean {
  return taskBelongsToThisDaemon(task);
}

// ─── Chinese NL parsing (schedule portion only, returns ParsedSchedule) ─────

const WEEKDAY_MAP: Record<string, number> = {
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0,
};

function parseTimeHM(s: string): { hour: number; minute: number; rest: string } | null {
  let m = s.match(/^(\d{1,2})[::：](\d{2})\s*(.*)/s);
  if (m) {
    const hour = parseInt(m[1], 10);
    const minute = parseInt(m[2], 10);
    return hour <= 23 && minute <= 59 ? { hour, minute, rest: m[3] } : null;
  }
  m = s.match(/^(\d{1,2})点(\d{1,2})分?\s*(.*)/s);
  if (m) {
    const hour = parseInt(m[1], 10);
    const minute = parseInt(m[2], 10);
    return hour <= 23 && minute <= 59 ? { hour, minute, rest: m[3] } : null;
  }
  m = s.match(/^(\d{1,2})点\s*(.*)/s);
  if (m) {
    const hour = parseInt(m[1], 10);
    return hour <= 23 ? { hour, minute: 0, rest: m[2] } : null;
  }
  return null;
}

/** Parse Chinese NL → { parsed, rest } where rest is the remaining text after schedule. */
function parseChineseSchedule(input: string): { parsed: ParsedSchedule; rest: string } | null {
  const s = input.trim();

  // 工作日每天 HH:MM
  let m = s.match(/^(?:每个?工作日|工作日每[天日])\s*(.*)/);
  if (m) {
    const t = parseTimeHM(m[1]);
    if (t) {
      const parsed = validatedCronPS(`${t.minute} ${t.hour} * * 1-5`, `工作日 ${t.hour}:${String(t.minute).padStart(2,'0')}`);
      if (parsed) return { parsed, rest: t.rest };
    }
  }

  // 每天/每日 HH:MM
  m = s.match(/^每[天日]\s*(.*)/);
  if (m) {
    const t = parseTimeHM(m[1]);
    if (t) {
      const parsed = validatedCronPS(`${t.minute} ${t.hour} * * *`, `每天 ${t.hour}:${String(t.minute).padStart(2,'0')}`);
      if (parsed) return { parsed, rest: t.rest };
    }
  }

  // 每周X HH:MM
  m = s.match(/^每周([一二三四五六日天])\s*(.*)/);
  if (m) {
    const day = WEEKDAY_MAP[m[1]] ?? 1;
    const t = parseTimeHM(m[2]);
    if (t) {
      const parsed = validatedCronPS(`${t.minute} ${t.hour} * * ${day}`, `每周${m[1]} ${t.hour}:${String(t.minute).padStart(2,'0')}`);
      if (parsed) return { parsed, rest: t.rest };
    }
  }

  // 每月X号 HH:MM
  m = s.match(/^每月(\d{1,2})[号日]\s*(.*)/);
  if (m) {
    const dom = parseInt(m[1], 10);
    const t = parseTimeHM(m[2]);
    if (dom >= 1 && dom <= 31 && t) {
      const parsed = validatedCronPS(`${t.minute} ${t.hour} ${dom} * *`, `每月${dom}号 ${t.hour}:${String(t.minute).padStart(2,'0')}`);
      if (parsed) return { parsed, rest: t.rest };
    }
  }

  const step = parseChineseCronStep(s);
  if (step) {
    const parsed = validatedCronPS(step.expr, step.display);
    if (parsed) return { parsed, rest: step.rest };
  }

  // N分钟后
  m = s.match(/^(\d+)\s*分钟后\s*(.*)/);
  if (m) {
    const min = parseInt(m[1]);
    const runAt = new Date(Date.now() + min * 60_000).toISOString();
    return { parsed: { kind: 'once', runAt, display: `${min} 分钟后` }, rest: m[2] };
  }

  // N小时后
  m = s.match(/^(\d+)\s*小时后\s*(.*)/);
  if (m) {
    const h = parseInt(m[1]);
    const runAt = new Date(Date.now() + h * 3600_000).toISOString();
    return { parsed: { kind: 'once', runAt, display: `${h} 小时后` }, rest: m[2] };
  }

  // 明天 HH:MM
  m = s.match(/^明天\s*(.*)/);
  if (m) {
    const t = parseTimeHM(m[1]);
    if (t) {
      // 「明天HH:MM」是墙上时间：解析到 scheduleTimeZone()（与 cron 触发/显示同源），
      // 而非主机本地 setHours() —— 否则在非目标时区主机上，一次性与重复类会错开一个时差。
      const d = zonedTomorrowAt(scheduleTimeZone(), t.hour, t.minute);
      return { parsed: { kind: 'once', runAt: d.toISOString(), display: `明天 ${t.hour}:${String(t.minute).padStart(2,'0')}` }, rest: t.rest };
    }
  }

  return null;
}

function cronPS(expr: string, display: string): ParsedSchedule {
  return { kind: 'cron', expr, display };
}

function validatedCronPS(expr: string, display: string): ParsedSchedule | null {
  try {
    const job = new Cron(expr, { timezone: scheduleTimeZone() });
    if (!job.nextRun()) return null;
    return cronPS(expr, display);
  } catch {
    return null;
  }
}

// ─── Public parser: arbitrary schedule string → ParsedSchedule ──────────────

/**
 * Parse a bare schedule string (no prompt).  Supports:
 *   - Chinese NL: "每日17:50" / "每周一10:00" / "30分钟后" / "明天9:00"
 *   - English duration: "30m", "2h", "1d" (one-shot from now)
 *   - English interval: "every 30m", "every 2h"
 *   - Cron expression: "0 9 * * *" (5 space-separated fields)
 *   - ISO timestamp: "2026-05-01T10:00:00" (one-shot at time)
 */
export function parseSchedule(input: string): ParsedSchedule {
  const s = input.trim();
  if (!s) throw new Error('empty schedule');

  // Chinese NL (match only the schedule portion — prompt is separate)
  const zh = parseChineseSchedule(s);
  if (zh && !zh.rest.trim()) return zh.parsed;
  if (zh && zh.rest.trim()) {
    // Caller passed "每日17:50" without prompt — rest should be empty for bare parse
    return zh.parsed;
  }

  // "every Xm/h/d"
  let m = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const minutes = durationToMinutes(m[1], m[2]);
    if (minutes <= 0) {
      throw new Error(`invalid schedule '${input}': interval minutes must be a positive integer`);
    }
    // Reject steps so large that the next-run instant exceeds the Date range
    // (e.g. `every 99999999d`); otherwise computeNextRun would throw RangeError.
    if (!Number.isFinite(minutes) || Number.isNaN(new Date(Date.now() + minutes * 60_000).getTime())) {
      throw new Error(`invalid schedule '${input}': interval is too large to compute a future run`);
    }
    return { kind: 'interval', minutes, display: `every ${minutes}m` };
  }

  // Cron (5 fields, all cron chars)
  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts.every(p => /^[\d*\-,/]+$/.test(p))) {
    try {
      const job = new Cron(s, { timezone: scheduleTimeZone() });
      if (!job.nextRun()) {
        throw new Error('expression never produces a future run');
      }
      return { kind: 'cron', expr: s, display: s };
    } catch (err: any) {
      throw new Error(`invalid cron expression '${s}': ${err.message}`);
    }
  }

  // ISO timestamp. NOTE: a string WITH an explicit offset/Z is absolute; a bare
  // `YYYY-MM-DDTHH:MM` (no offset) is parsed by JS in the HOST-local zone, NOT
  // scheduleTimeZone() — this is deliberate (an explicit timestamp carries its
  // own zone contract; we don't reinterpret it). Only the DISPLAY uses the
  // effective zone. The NL「明天HH:MM」path (above) is the tz-aware one.
  if (/^\d{4}-\d{2}-\d{2}(T| |$)/.test(s)) {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) {
      return { kind: 'once', runAt: dt.toISOString(), display: `once at ${dt.toLocaleString('zh-CN', { timeZone: scheduleTimeZone() })}` };
    }
  }

  // English duration "30m" / "2h" / "1d"
  m = s.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const minutes = durationToMinutes(m[1], m[2]);
    const runAt = new Date(Date.now() + minutes * 60_000).toISOString();
    return { kind: 'once', runAt, display: `once in ${s}` };
  }

  // English NL: "every day at 9:00", "daily at 09:30", "weekdays at 9:00",
  // "every monday at 9:00", "every hour", "in 30 minutes", "tomorrow at 9:00"
  const en = parseEnglishSchedule(s);
  if (en && !en.rest) {
    if (en.kind === 'cron') {
      const parsed = validatedCronPS(en.expr, en.display);
      if (parsed) return parsed;
    } else if (en.kind === 'once_offset') {
      const runAt = new Date(Date.now() + en.ms).toISOString();
      return { kind: 'once', runAt, display: `once ${en.display}` };
    } else if (en.kind === 'once_tomorrow') {
      const d = zonedTomorrowAt(scheduleTimeZone(), en.hour, en.minute);
      return { kind: 'once', runAt: d.toISOString(), display: en.display };
    }
  }

  throw new Error(`invalid schedule '${input}'. Use '30m' / 'every 2h' / '0 9 * * *' / '2026-05-01T10:00' / 每日17:50`);
}

function durationToMinutes(numStr: string, unit: string): number {
  const u = unit[0].toLowerCase();
  const mult = u === 'm' ? 1 : u === 'h' ? 60 : u === 'd' ? 1440 : NaN;
  if (isNaN(mult)) throw new Error(`unknown duration unit: ${unit}`);
  return parseInt(numStr) * mult;
}

// ─── NL schedule-with-prompt parser (for /schedule command) ─────────────────

interface ParseNLResult {
  parsed: ParsedSchedule;
  prompt: string;
  name: string;
}

/**
 * Parse a natural-language /schedule command, splitting the schedule portion
 * from the prompt (the task instruction).  Used by the /schedule command
 * handler where user types e.g. "/schedule 每日17:50 帮我看看AI新闻".
 */
export function parseNaturalSchedule(input: string): ParseNLResult | null {
  const trimmed = input.trim();
  const zh = parseChineseSchedule(trimmed);
  let parsed: ParsedSchedule | null = zh?.parsed ?? null;
  let rest = zh?.rest ?? '';

  if (!parsed) {
    const en = parseEnglishSchedule(trimmed);
    if (!en || !en.rest) return null;
    if (en.kind === 'cron') {
      parsed = validatedCronPS(en.expr, en.display);
    } else if (en.kind === 'once_offset') {
      const runAt = new Date(Date.now() + en.ms).toISOString();
      parsed = { kind: 'once', runAt, display: `once ${en.display}` };
    } else if (en.kind === 'once_tomorrow') {
      const d = zonedTomorrowAt(scheduleTimeZone(), en.hour, en.minute);
      parsed = { kind: 'once', runAt: d.toISOString(), display: en.display };
    }
    if (!parsed) return null;
    rest = en.rest;
  }

  // Clean prompt: remove leading connectors and quotes
  let prompt = rest.replace(/^[给帮]我\s*/, '').trim();
  prompt = prompt.replace(/^["'"「](.+?)["'"」]$/, '$1').trim();
  if (!prompt) return null;

  const name = prompt.length > 20 ? prompt.substring(0, 20) + '...' : prompt;
  return { parsed, prompt, name };
}

function extractExecutionPositionModifier(prompt: string): {
  executionPosition?: Extract<ScheduleExecutionPosition, 'top-level' | 'new-topic' | 'task'>;
  prompt: string;
} {
  const topLevelZh = prompt.match(/^\s*(?:群消息顶层|群顶层|顶层)(?:执行|运行)?[\s,，、:：。-]+(.+)$/s);
  if (topLevelZh && topLevelZh[1].trim()) return { executionPosition: 'top-level', prompt: topLevelZh[1].trim() };
  const topLevelEn = prompt.match(/^\s*(?:group\s+)?top[\s-]?level[\s,:：-]+(.+)$/is);
  if (topLevelEn && topLevelEn[1].trim()) return { executionPosition: 'top-level', prompt: topLevelEn[1].trim() };

  const zh = prompt.match(/^\s*(?:每次|每回|每天|每日)?\s*[开起另一个新的\s]*新[开起另一个新的\s]*话题[\s,，、:：。-]*(.+)$/s);
  if (zh && zh[1].trim()) return { executionPosition: 'new-topic', prompt: zh[1].trim() };
  const en = prompt.match(/^\s*(?:every\s+run\s+in\s+a\s+)?new[\s-]?topic[\s,:：-]+(.+)$/is);
  if (en && en[1].trim()) return { executionPosition: 'new-topic', prompt: en[1].trim() };

  // Dedicated per-task topic: 独立话题 / 专属话题 (and English dedicated/task/
  // own topic). Must stay distinct from the 新话题 / new-topic patterns above —
  // a task topic is created once and reused across that task's own fires.
  const taskZh = prompt.match(/^\s*(?:每次|每回|每天|每日)?\s*(?:独立|专属)(?:的)?话题[\s,，、:：。-]*(.+)$/s);
  if (taskZh && taskZh[1].trim()) return { executionPosition: 'task', prompt: taskZh[1].trim() };
  const taskEn = prompt.match(/^\s*(?:every\s+run\s+in\s+(?:its\s+own|a\s+dedicated)\s+topic|(?:dedicated|task|own)[\s-]?topic)[\s,:：-]+(.+)$/is);
  if (taskEn && taskEn[1].trim()) return { executionPosition: 'task', prompt: taskEn[1].trim() };
  return { prompt };
}

/** Backward-compatible parser; `deliver:new-topic` means a routing modifier
 * was present. New callers should also read extractScheduleModifiers.position. */
export function extractDeliveryMode(prompt: string): { deliver: 'origin' | 'new-topic'; prompt: string } {
  const parsed = extractExecutionPositionModifier(prompt);
  return parsed.executionPosition
    ? { deliver: 'new-topic', prompt: parsed.prompt }
    : { deliver: 'origin', prompt };
}

/**
 * Detect a leading "silent" keyword in a /schedule prompt and strip it.  Lets
 * users write `/schedule 每30分钟 静默 检查服务，挂了才报警` so fires post no
 * "🕐 task started" banner and the model decides whether to `botmux send`.
 * The keyword must be followed by whitespace/punctuation — a prompt that
 * merely *starts with* 静默 as part of a longer word (静默模式…) is left
 * untouched only when nothing separates it, so document the spaced form.
 */
export function extractSilentMode(prompt: string): { silent: boolean; prompt: string } {
  const zh = prompt.match(/^\s*(?:静默|悄悄)(?:执行|运行|地)?[\s,，、:：。-]+(.+)$/s);
  if (zh && zh[1].trim()) return { silent: true, prompt: zh[1].trim() };
  const en = prompt.match(/^\s*silent(?:ly)?[\s,:：-]+(.+)$/is);
  if (en && en[1].trim()) return { silent: true, prompt: en[1].trim() };
  return { silent: false, prompt };
}

/**
 * Extract both /schedule prompt modifiers regardless of their order.
 * `deliver:new-topic` remains a compatibility token indicating that a routing
 * modifier was present. `executionPosition` carries the unambiguous modern
 * value: group top level, a fresh topic on every run, or the task's own
 * dedicated topic. The dedicated-task position stays `deliver:'origin'` — it
 * is a normal in-chat delivery target, not the legacy new-topic delivery.
 */
export function extractScheduleModifiers(prompt: string): {
  deliver: 'origin' | 'new-topic';
  executionPosition?: Extract<ScheduleExecutionPosition, 'top-level' | 'new-topic' | 'task'>;
  silent: boolean;
  prompt: string;
} {
  let deliver: 'origin' | 'new-topic' = 'origin';
  let executionPosition: Extract<ScheduleExecutionPosition, 'top-level' | 'new-topic' | 'task'> | undefined;
  let silent = false;
  let rest = prompt;
  // Two keywords max — loop twice so either order is handled.
  for (let i = 0; i < 2; i++) {
    const d = extractExecutionPositionModifier(rest);
    if (d.executionPosition) {
      if (d.executionPosition !== 'task') deliver = 'new-topic';
      executionPosition = d.executionPosition;
      rest = d.prompt;
      continue;
    }
    const s = extractSilentMode(rest);
    if (s.silent) { silent = true; rest = s.prompt; continue; }
    break;
  }
  return { deliver, ...(executionPosition ? { executionPosition } : {}), silent, prompt: rest };
}

// ─── next-run computation ───────────────────────────────────────────────────

/** Advance an interval schedule's next run time along its original planned grid.
 *  Anchoring automatic runs to `plannedMs + (Math.floor((nowMs - plannedMs) / periodMs) + 1) * periodMs`
 *  prevents 0~30s polling jitter from accumulating across cycles, while skipping straight
 *  to the next future grid slot whenever multiple periods elapsed (no catch-up storm). */
export function advanceIntervalNextRun(plannedMs: number, nowMs: number, periodMs: number): number {
  if (!Number.isFinite(periodMs) || periodMs <= 0 || !Number.isFinite(nowMs)) {
    return Number.NaN;
  }
  if (!Number.isFinite(plannedMs)) {
    return nowMs + periodMs;
  }
  const elapsedPeriods = nowMs >= plannedMs ? Math.floor((nowMs - plannedMs) / periodMs) : 0;
  return plannedMs + (elapsedPeriods + 1) * periodMs;
}

/** Keep a cron instant and its originating zone together, even if the host
 * timezone is edited while an asynchronous admission is in flight. */
export function computeRunPlan(
  parsed: ParsedSchedule,
  lastRunAt?: string,
  timezone?: string,
  plannedRunAt?: string,
) {
  const zone = parsed.kind === 'cron' ? timezone ?? scheduleTimeZone() : undefined;
  const nextRunAt = computeNextRun(parsed, lastRunAt, zone, plannedRunAt) ?? undefined;
  return { nextRunAt, ...(zone ? { nextRunTimeZone: zone } : {}) };
}

/** Compute the next run time for a parsed schedule. Returns ISO string, or null if exhausted. */
export function computeNextRun(
  parsed: ParsedSchedule,
  lastRunAt?: string,
  timezone?: string,
  plannedRunAt?: string,
): string | null {
  const now = Date.now();

  if (parsed.kind === 'once') {
    if (lastRunAt) return null; // one-shot has already run
    if (!parsed.runAt) return null;
    const runAtMs = new Date(parsed.runAt).getTime();
    // Allow ONESHOT_GRACE_SECONDS for late firing
    if (runAtMs >= now - ONESHOT_GRACE_SECONDS * 1000) return parsed.runAt;
    return null;
  }

  if (parsed.kind === 'interval') {
    if (!parsed.minutes || !Number.isFinite(parsed.minutes) || parsed.minutes <= 0) return null;
    const periodMs = parsed.minutes * 60_000;
    const parsedLast = lastRunAt ? Date.parse(lastRunAt) : Number.NaN;
    const base = Number.isFinite(parsedLast) ? parsedLast : now;
    const parsedPlanned = plannedRunAt ? Date.parse(plannedRunAt) : Number.NaN;
    const nextMs = Number.isFinite(parsedPlanned)
      ? advanceIntervalNextRun(parsedPlanned, base, periodMs)
      : base + periodMs;
    const next = new Date(nextMs);
    // An absurd step (e.g. `every 99999999d`) overflows the Date range; treat
    // it as "no computable next run" so callers reject rather than hit RangeError.
    return Number.isNaN(next.getTime()) ? null : next.toISOString();
  }

  if (parsed.kind === 'cron') {
    if (!parsed.expr) return null;
    try {
      const job = new Cron(parsed.expr, { timezone: timezone ?? scheduleTimeZone() });
      const next = nextCronAfter(job, now);
      return next ? next.toISOString() : null;
    } catch {
      return null;
    }
  }

  return null;
}

/** Compute grace window (how late a missed run can be and still catch up) */
function computeGraceSeconds(parsed: ParsedSchedule): number {
  let periodSec: number;
  if (parsed.kind === 'interval' && parsed.minutes) {
    periodSec = parsed.minutes * 60;
  } else if (parsed.kind === 'cron' && parsed.expr) {
    try {
      const job = new Cron(parsed.expr, { timezone: scheduleTimeZone() });
      const first = nextCronAfter(job, Date.now());
      const second = first ? nextCronAfter(job, first.getTime()) : null;
      periodSec = first && second ? (second.getTime() - first.getTime()) / 1000 : MIN_GRACE_SECONDS;
    } catch {
      periodSec = MIN_GRACE_SECONDS;
    }
  } else {
    return MIN_GRACE_SECONDS;
  }
  const grace = Math.floor(periodSec / 2);
  return Math.max(MIN_GRACE_SECONDS, Math.min(grace, MAX_GRACE_SECONDS));
}

/**
 * Apply a peer's durable observation to the local task. Lifecycle occurrences
 * deliberately wait for settlement: advancing at claim time would either lose
 * the global repeat count or make a closing retry impossible to take over.
 */
export function reconcileDurableClaimedTask(
  current: ScheduledTask,
  record: DurableScheduleFireRecord,
  deadlineDue: boolean,
  timezone = scheduleTimeZone(),
): ScheduledTask | undefined {
  if (current.lastStatus === 'running' || current.manualRunRequested) return undefined;
  const winnerIso = new Date(record.claimedAt).toISOString();
  const alignedNext = record.plannedNextRunAt ?? computeNextRun(current.parsed, winnerIso, timezone) ?? undefined;

  if (deadlineDue && current.untilDone?.status === 'open') {
    const remote = record.settlement?.untilDone;
    if (!remote) return undefined;
    if (remote.status === 'open') {
      return {
        ...current,
        lastRunAt: winnerIso,
        // A retry window parks the regular cadence. With no retryAt (operator
        // release), deadlineDue remains true and the same key can be re-claimed.
        nextRunAt: remote.finalRetryAt ?? current.nextRunAt,
        untilDone: remote,
      };
    }
    return {
      ...current,
      enabled: false,
      disabledReason: 'once_completed',
      lastRunAt: winnerIso,
      nextRunAt: undefined,
      untilDone: remote,
    };
  }

  const repeatTimes = finiteRepeatTimes(current);
  if (repeatTimes) {
    const remote = record.settlement?.repeat;
    if (!remote) return undefined;
    const completed = Math.max(current.repeat?.completed ?? 0, remote.completed);
    const exhausted = remote.exhausted || completed >= repeatTimes;
    return {
      ...current,
      ...(exhausted ? { enabled: false, disabledReason: 'once_completed' as const } : {}),
      lastRunAt: winnerIso,
      nextRunAt: exhausted ? undefined : alignedNext,
      repeat: { ...current.repeat!, completed },
    };
  }

  const cron = current.parsed.kind === 'cron' && record.occurrenceRunAt;
  const sameWallTime = cron && (record.cronWallTime === undefined
    || record.cronWallTime === cronWallTime(Date.parse(cron), timezone));
  return { ...current, lastRunAt: winnerIso, nextRunAt: alignedNext,
    ...(sameWallTime ? { cronFoldClaims: recordCronClaim(current, cron, timezone) } : {}) };
}

// ─── Tick loop ──────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

function cronWallTime(at: number, zone: string): number {
  const d = new CronDate(new Date(at), zone);
  return Date.UTC(d.year, d.month, d.day, d.hour, d.minute, d.second);
}

// Some runtimes preserve IANA aliases (US/Eastern vs America/New_York).
// Compare the actual clock on both sides of a nearby offset transition.
function sameCronClock(previous: string, timezone: string, at: number): boolean {
  if (previous === timezone) return true;
  try {
    return [at, at - DAY_MS, at + DAY_MS].every(ms => cronWallTime(ms, previous) === cronWallTime(ms, timezone));
  } catch {
    return false; // An obsolete zone in a persisted plan needs recomputation.
  }
}

/** Find the other pass through a repeated wall time, including half-hour folds. */
function pairedCronInstant(at: number, zone: string, direction: 1 | -1): number | undefined {
  const adjacent = at + direction * DAY_MS;
  if (!Number.isFinite(new Date(adjacent).getTime())) return;
  const wall = cronWallTime(at, zone);
  const shift = wall + direction * DAY_MS - cronWallTime(adjacent, zone);
  if (direction * shift > 0 && cronWallTime(at + shift, zone) === wall) return at + shift;
}

/** A rollback can repeat several distinct cron slots. Remember just their
 * second UTC instants until they pass. Manual runs and completion times are
 * not evidence that any of these slots was claimed. */
function recordCronClaim(task: ScheduledTask, instant: string, timeZone: string): ScheduledTask['cronFoldClaims'] {
  const at = Date.parse(instant);
  if (!Number.isFinite(at)) return task.cronFoldClaims;
  const claims = task.cronFoldClaims?.filter(claim => claim.at > at) ?? [];
  const duplicate = pairedCronInstant(at, timeZone, 1);
  if (duplicate !== undefined) claims.push({ timeZone, at: duplicate });
  return claims.length ? claims : undefined;
}

type CronRealignContext = { timezone: string; mode: 'startup' | 'live' };

function keepCronPlan(task: ScheduledTask, { timezone, mode }: CronRealignContext, now: number): boolean {
  if (!task.nextRunAt) return false;
  const planned = Date.parse(task.nextRunAt);
  if (!Number.isFinite(planned)) return false;
  if (task.cronFoldClaims?.some(claim => claim.at === planned && sameCronClock(claim.timeZone, timezone, planned))) return false;
  if (task.nextRunTimeZone && Math.abs(planned - now) < DAY_MS
    && sameCronClock(task.nextRunTimeZone, timezone, planned)) return true;
  if (planned > now) return false;
  // Lark historically catches up overdue jobs on startup even after a zone
  // change. Live changes and native delivery retain only a shared due time.
  if (mode === 'startup' && !task.nativeGroupRevision) return true;
  try {
    return !!task.parsed.expr && new Cron(task.parsed.expr, { timezone }).match(task.nextRunAt);
  } catch {
    return true; // A malformed legacy cron must not block other tasks.
  }
}

function clearSchedulerTimers(): void {
  if (initialTickTimer) { clearTimeout(initialTickTimer); initialTickTimer = null; }
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

function isTickGenerationStale(generation: number): boolean {
  return generation !== schedulerGeneration;
}

async function tick(generation = schedulerGeneration): Promise<void> {
  if (isTickGenerationStale(generation)) return;
  retryPendingDurableSettlements();
  for (const retry of pendingNativeSettlements.values()) retry();
  let tasks = runtimeTasks();
  const now = Date.now();

  // Re-align to a changed effective timezone before the fire loop.
  const tz = scheduleTimeZone();
  const zoneChanged = lastTickTz !== null && lastTickTz !== tz;
  // A task can be created or edited in a different zone between two ticks,
  // even when the effective zone at both ticks is identical.
  if (zoneChanged || pendingCronRealigns.size || tasks.some(t => t.enabled && t.nextRunTimeZone && t.nextRunTimeZone !== tz)) {
    applyCronRealign(tasks, { timezone: tz, mode: 'live' }, now);
    // Authority writes do not mutate the snapshots already read. A cron time
    // due in the old zone must not fire in this tick after we moved it.
    tasks = runtimeTasks();
  }
  if (zoneChanged) {
    // Tell the dashboard/web the effective zone changed so open tabs re-render
    // schedule times in the new zone (even when no cron task needed recompute).
    dashboardEventBus.publish({ type: 'schedule.timezone', body: { timezone: tz } });
    logger.info(`[scheduler] schedule timezone ${lastTickTz} → ${tz}; re-aligned enabled cron next-runs`);
  }
  lastTickTz = tz;

  for (const task of tasks) {
    if (isTickGenerationStale(generation)) return;
    if (!taskBelongsToThisDaemon(task)) continue;
    if (pendingCronRealigns.has(task.id)) continue;
    // A message that arrived while a run was in flight fires once that run has
    // settled and its turn has left the model session (see fireTaskByMessage).
    // The timed occurrence below then waits for this run, exactly as it waits
    // for any running run.
    const queuedMessage = task.messageTriggerState?.pending;
    if (queuedMessage && task.messageTrigger && task.lastStatus !== 'running' && !task.deferredRun) {
      if (!taskTurnStillOpen(task)) {
        fireTaskByMessage(task.id, { messageId: queuedMessage.messageId, senderId: queuedMessage.senderId,
          chatId: queuedMessage.chatId, content: queuedMessage.content, attachments: queuedMessage.attachments,
          drainPending: true }, task.larkAppId);
        continue;
      }
      // Keep the first due timed occurrence on its existing schedule, but do
      // not let an unbounded succession of later runs overtake the waiting
      // message. lastRunAt predates pending.at until one such run has claimed.
      const pendingAt = Date.parse(queuedMessage.at);
      const lastRunAt = Date.parse(task.lastRunAt ?? '');
      if (Number.isFinite(pendingAt) && Number.isFinite(lastRunAt) && lastRunAt >= pendingAt) continue;
    }
    // A parked run is retried on its own clock, independently of enabled /
    // nextRunAt: the occurrence was already consumed and must settle exactly
    // once. It reuses the stored runId so a retry cannot mint a second run.
    if (task.deferredRun) {
      const deferred = task.deferredRun;
      // Acceptance is already terminal evidence even if a human paused or
      // completed the task during the settlement window. Finish that run once
      // before considering timeout, without dispatching anything new.
      if (deferredRunFullyAccepted(deferred)) {
        recordDispatchOutcome(task, {
          runId: deferred.runId,
          trigger: 'scheduler',
          startedAt: deferred.since,
        }, 'executed');
        continue;
      }
      // Single bounded exit: a handoff that never clears must not leave the
      // occurrence parked forever with no settlement and no alert.
      const since = Date.parse(deferred.since);
      if (Number.isFinite(since) && now - since >= TRAEX_DEFERRED_RUN_TIMEOUT_MS) {
        settleParkedRunOnce(
          task.id,
          deferred.runId,
          `scheduled run waited for target admission for ${Math.round((now - since) / 60_000)} minutes`,
          task.larkAppId,
        );
        continue;
      }
      // A parked run only retries while the task is still allowed to run: a
      // person pausing it must not be overridden by the retry clock. The
      // manual authorization minted for the original claim keeps a
      // disabled-at-claim task alive for this same run.
      const eligible = task.enabled || task.manualRunRequested
        || task.manualRunAuthorization?.runId === deferred.runId;
      if (!eligible) continue;
      if (task.lastStatus === 'running') continue;
      if (!task.manualRunRequested && deferred.retryAt && now < Date.parse(deferred.retryAt)) continue;
      const retryContext: ScheduleExecutionContext = {
        runId: deferred.runId,
        trigger: task.manualRunRequested ? 'dashboard' : 'scheduler',
        startedAt: new Date().toISOString(),
      };
      const claim = claimDeferredRunForDispatch(task.id, deferred.runId);
      if (!claim.ok) {
        if (claim.error !== 'already_running') {
          logger.warn(`[scheduler] deferred retry for ${task.id} not admitted: ${claim.error}`);
        }
        continue;
      }
      const claimedTask = claim.task;
      if (claimedTask.manualRunRequested) retryContext.trigger = 'dashboard';
      logger.info(`[scheduler] Task "${claimedTask.name}" (${claimedTask.id}) retrying parked run ${deferred.runId}`);
      runClaimedExecution(claimedTask, retryContext);
      continue;
    }
    if (!task.enabled && !task.manualRunRequested) continue;

    // An until-done task past its deadline gets its closing run now, whatever
    // its regular schedule says (see schedule-until-done.ts).
    const deadlineDue = untilDoneDeadlineDue(task, now);
    let effectiveNextRunAt = task.nextRunAt;
    let staleRepeatObservation = false;
    let withinGraceWindow = false;
    if (!deadlineDue) {
      // A failed closing run owns its retry window: while it is open the
      // regular cadence must not claim — even when some writer (a resume, a
      // queued run-now, a cron timezone realign, a schedule edit) has moved
      // nextRunAt into the past. The window, not that value, is the claim
      // floor; the closing retry re-arms the cadence when it settles.
      const closingRetryAt = task.untilDone?.status === 'open' ? task.untilDone.finalRetryAt : undefined;
      if (closingRetryAt && now < Date.parse(closingRetryAt)) continue;
      let nextRunAt = task.nextRunAt;
      if (!nextRunAt || !Number.isFinite(Date.parse(nextRunAt))) {
        // A malformed legacy instant must not fire or block the other tasks.
        const recovered = computeRunPlan(task.parsed, task.lastRunAt, tz);
        if (!recovered.nextRunAt) continue;
        nextRunAt = recovered.nextRunAt;
        mutateRuntimeTask(task.id, current => ({ ...current, ...recovered }));
      }
      effectiveNextRunAt = nextRunAt;

      const nextMs = new Date(nextRunAt).getTime();
      if (nextMs > now) continue;

      // Fast-forward stale automatic occurrences. A durable manual request must
      // reach claimRun, which consumes it, instead of leaking into a future tick.
      // Either way the missed occurrence is recorded in the task's ledger; an
      // open until-done task catches up once instead of skipping ahead.
      // A run still in flight is not a miss — the claim below refuses it, and
      // re-recording every tick would inflate the missed ledger for the whole
      // overlap (the same gate keeps a busy normal task from fast-forwarding
      // past occurrences its running turn still owns).
      if (task.parsed.kind !== 'once' && !task.manualRunRequested && task.lastStatus !== 'running') {
        const grace = computeGraceSeconds(task.parsed);
        if ((now - nextMs) / 1000 > grace) {
          const missedAt = new Date(nextMs).toISOString();
          const lateSeconds = Math.round((now - nextMs) / 1000);
          if (isUntilDoneOpen(task)) {
            logger.info(`[scheduler] Task "${task.name}" missed window (${lateSeconds}s late, grace=${grace}s); until-done task catches up now`);
            mutateRuntimeTask(task.id, current => ({ ...current, runStats: recordMissed(current.runStats, missedAt) }));
          } else if (durableScheduleGate && finiteRepeatTimes(task)) {
            // Replay every durable settlement while catching up so this replica
            // cannot skip another winner's repeat count. An absent stale record
            // is handled as the usual miss below, never as a late execution.
            staleRepeatObservation = true;
          } else {
            const plan = computeRunPlan(task.parsed, new Date(now).toISOString(), tz);
            if (plan.nextRunAt) {
              logger.info(`[scheduler] Task "${task.name}" missed window (${lateSeconds}s late, grace=${grace}s), fast-forward to ${plan.nextRunAt}`);
              mutateRuntimeTask(task.id, current => ({ ...current, ...plan,
                runStats: recordMissed(current.runStats, missedAt) }));
              continue;
            }
          }
        } else {
          withinGraceWindow = true;
        }
      }
    }

    const executionContext = createExecutionContext('scheduler');
    const plannedAnchor = withinGraceWindow && !task.manualRunRequested && !deadlineDue && task.parsed.kind === 'interval'
      ? effectiveNextRunAt
      : undefined;
    const plan = computeRunPlan(task.parsed, executionContext.startedAt, tz, plannedAnchor);
    if (durableScheduleGate && !task.manualRunRequested) {
      if (task.lastStatus === 'running') continue;
      const gateAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
      if (!gateAppId) continue;
      const cronAt = task.parsed.kind === 'cron' && effectiveNextRunAt && !deadlineDue && !finiteRepeatTimes(task)
        ? Date.parse(effectiveNextRunAt) : undefined;
      const firstFold = cronAt !== undefined ? pairedCronInstant(cronAt, tz, -1) : undefined;
      const claimRes = await durableScheduleGate.claimOccurrence({
        task,
        larkAppId: gateAppId,
        deadlineDue,
        nextRunAt: effectiveNextRunAt,
        ...(cronAt !== undefined ? { cronWallTime: cronWallTime(cronAt, tz) } : {}),
        ...(firstFold !== undefined ? { firstFoldAt: new Date(firstFold).toISOString() } : {}),
        ...(plan.nextRunAt ? { plannedNextRunAt: plan.nextRunAt } : {}),
        ...(staleRepeatObservation ? { stale: true } : {}),
        runId: executionContext.runId,
      });
      if (isTickGenerationStale(generation)) return;
      if (claimRes.kind === 'yielded') {
        logger.debug(`[scheduler] Task "${task.name}" (${task.id}) yielded for replica pool (${claimRes.reason})`);
        continue;
      }
      if (claimRes.kind === 'repeat_state') {
        mutateRuntimeTask(task.id, current => {
          if (!finiteRepeatTimes(current) || current.lastStatus === 'running' || current.manualRunRequested) return;
          const preserveLocalPlan = !!current.lastRunAt
            && Date.parse(current.lastRunAt) > claimRes.state.settledAt;
          const completed = Math.max(current.repeat?.completed ?? 0, claimRes.state.completed);
          const exhausted = claimRes.state.exhausted || completed >= finiteRepeatTimes(current)!;
          return {
            ...current,
            ...(exhausted ? { enabled: false, disabledReason: 'once_completed' as const } : {}),
            lastRunAt: new Date(claimRes.state.settledAt).toISOString(),
            nextRunAt: exhausted
              ? undefined
              : preserveLocalPlan ? current.nextRunAt : claimRes.state.plannedNextRunAt ?? current.nextRunAt,
            repeat: { ...current.repeat!, completed },
          };
        });
        continue;
      }
      if (claimRes.kind === 'terminated') {
        mutateRuntimeTask(task.id, current => ({
          ...current,
          enabled: false,
          disabledReason: 'once_completed',
          nextRunAt: undefined,
          untilDone: claimRes.untilDone,
        }));
        continue;
      }
      if (claimRes.kind === 'stale') {
        const missedAt = effectiveNextRunAt ?? task.nextRunAt ?? executionContext.startedAt;
        if (plan.nextRunAt) {
          mutateRuntimeTask(task.id, current => ({ ...current, ...plan,
            runStats: recordMissed(current.runStats, missedAt) }));
        }
        continue;
      }
      if (claimRes.kind === 'unavailable') {
        logger.warn(`[scheduler] Task "${task.name}" (${task.id}) skipped fail-closed (${claimRes.reason})`);
        continue;
      }
      if (claimRes.kind === 'fold_claimed') {
        // The peer's plan may belong to another zone. Advance on our own grid.
        mutateRuntimeTask(task.id, current => current.nextRunAt === effectiveNextRunAt && current.enabled
          && !current.manualRunRequested && current.lastStatus !== 'running' ? { ...current, ...plan } : undefined);
        continue;
      }
      if (claimRes.kind === 'already_claimed') {
        mutateRuntimeTask(task.id, current => reconcileDurableClaimedTask(current, claimRes.record, deadlineDue, tz));
        logger.debug(
          `[scheduler] Task "${task.name}" (${task.id}) already claimed by replica ${claimRes.record.ownerReplicaId}`,
        );
        continue;
      }
      if (deadlineDue || finiteRepeatTimes(task)) {
        durableClaimOccurrenceByRunId.set(executionContext.runId, claimRes.record.occurrenceKey);
      }
    }
    // Claim every due run before dispatch. Recurring tasks advance to their next
    // occurrence; one-shots persist lastRunAt and clear nextRunAt, so another
    // scheduler tick (or a daemon restart) cannot dispatch the same run while
    // its asynchronous model turn is still in flight. A precondition skip
    // explicitly restores a one-shot retry time in recordDispatchOutcome().
    const claim = {
      lastRunAt: executionContext.startedAt, lastRunId: executionContext.runId, ...plan,
      ...(task.parsed.kind === 'cron' && effectiveNextRunAt && !task.manualRunRequested && !deadlineDue
        ? { cronFoldClaims: recordCronClaim(task, effectiveNextRunAt, tz) } : {}),
    };
    const legacyClaim = !authorityStore ? scheduleStore.claimRun(task.id, {
      ...claim,
      ...(deadlineDue ? { untilDone: markUntilDoneFinalRun(task, executionContext.runId).untilDone } : {}),
    }) : undefined;
    const claimedTask = legacyClaim
      ? (legacyClaim.ok ? legacyClaim.task : undefined)
      : mutateRuntimeTask(task.id, current => {
          if (current.lastStatus === 'running' || (!current.enabled && !current.manualRunRequested)) return;
          const claimed: ScheduledTask = { ...current, ...claim,
            ...(current.nativeGroupRevision ? { nativeRunTrigger: 'scheduler' as const } : {}),
            lastStatus: 'running', lastError: undefined, lastDeliveryError: undefined,
            manualRunAuthorization: !current.enabled && current.manualRunRequested
              ? { runId: executionContext.runId, turnIds: [] } : undefined,
            // Re-arm for the next cycle: a pending manual flag belongs only to
            // the run that is being claimed now (mirrors legacy claimRun, which
            // deletes the field from storage and returns it on the snapshot).
            manualRunRequested: undefined };
          return deadlineDue ? markUntilDoneFinalRun(claimed, executionContext.runId) : claimed;
        });
    if (!claimedTask || claimedTask.lastRunId !== executionContext.runId) {
      publishDurableUnadmittedClaim(task, executionContext.runId);
      continue;
    }
    if (durableScheduleGate?.admitOccurrence && durableClaimOccurrenceByRunId.has(executionContext.runId)) {
      const gateAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
      if (!gateAppId) continue;
      const admitted = await durableScheduleGate.admitOccurrence({
        task,
        larkAppId: gateAppId,
        runId: executionContext.runId,
        occurrenceKey: durableClaimOccurrenceByRunId.get(executionContext.runId)!,
      });
      if (isTickGenerationStale(generation)) return;
      if (admitted.kind !== 'admitted') {
        // The local claim is already durable, but no dispatch is legal until the
        // shared admission fence lands. Roll back without consuming lifecycle.
        markRuntimeSkipped(task.id, task.parsed.kind === 'once' ? task.nextRunAt : undefined,
          executionContext.runId, undefined, true);
        continue;
      }
    }
    // Mirror claimRun: the claimed snapshot must still carry the manual flag
    // (it was cleared from storage) so this run is admitted as a manual/dashboard
    // run, even though future runs are scheduled again.
    if (!legacyClaim) {
      const wasManual = !!task.manualRunRequested;
      if (wasManual) (claimedTask as ScheduledTask).manualRunRequested = true;
    }
    // A run requested out-of-band (Dashboard / force-run) is admitted against
    // the manual calendar check rather than the scheduled non-working-day gate.
    if (claimedTask.manualRunRequested) executionContext.trigger = 'dashboard';
    // Admission uses the locked task snapshot, before any Bash gate/model/message.
    // A deadline closing run is not a calendar occurrence: the deadline is an
    // absolute promise, so it is admitted like a manual run.
    const calendarCheck = executionContext.trigger === 'scheduler' && !deadlineDue
      ? checkTaskCalendar(claimedTask, claimedTask.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope() ?? undefined)
      : manualCalendarCheck(claimedTask);
    if (calendarCheck && calendarCheck.status !== 'bypassed' && !calendarCheck.matches) {
      const calendarResult = markRuntimeCalendarBlocked(claimedTask.id, calendarCheck, executionContext.runId);
      emitFailureAlertIfNeeded(runtimeTask(claimedTask.id) ?? claimedTask, calendarResult);
      const status = calendarCheck.status === 'error' ? 'error' : 'skipped';
      logger.info(`[scheduler] Calendar ${calendarCheck.calendar}: ${calendarCheck.reason} (${calendarCheck.date ?? 'unknown date'}), task ${claimedTask.id} ${status}`);
      const appId = claimedTask.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
      if (appId) {
        try {
          appendScheduleRunLog({
            id: executionContext.runId, taskId: claimedTask.id, trigger: 'scheduler',
            startedAt: executionContext.startedAt, finishedAt: new Date().toISOString(),
            durationMs: Date.now() - Date.parse(executionContext.startedAt),
            outcome: status === 'skipped' ? 'calendar_skipped' : 'error',
            precondition: 'not_checked', additionalPrompt: false,
            calendarCheck, errorCode: status === 'error' ? calendarCheck.reason : undefined,
          }, appId);
        } catch (error) { logger.warn(`[scheduler] Calendar log unavailable: ${String(error)}`); }
      }
      dashboardEventBus.publish({ type: 'schedule.fired', body: {
        id: claimedTask.id, runAt: Date.now(), status, calendarCheck,
        error: status === 'error' ? calendarCheck.reason : undefined,
      } });
      emitScheduleFiredHook(claimedTask, status, status === 'error' ? calendarCheck.reason : undefined, executionContext.runId);
      continue;
    }
    if (calendarCheck) {
      claimedTask.lastCalendarCheck = calendarCheck;
      recordRuntimeCalendarCheck(claimedTask.id, calendarCheck);
    }
    logger.info(`[scheduler] Task "${claimedTask.name}" (${claimedTask.id}) triggered (kind=${claimedTask.parsed.kind})`);

    runClaimedExecution(claimedTask, executionContext);
  }
}

/** A gateway has already waited for the platform ACK. If SQLite is temporarily
 * unavailable, retry only the same run's settlement on the next tick. Keep the
 * claim in place. After a restart the gateway reconciles its receipt instead. */
const pendingNativeSettlements = new Map<string, () => void>();

function settleDispatch(task: ScheduledTask, runId: string, settle: () => void): void {
  if (!task.nativeGroupRevision) return settle();
  // Recovery already chose this run's outcome. Only its queued write may
  // retry it, even if a stopped gateway completes while SQLite is busy.
  if (pendingNativeSettlements.has(runId)) return;
  function attempt() {
    try {
      if (!runOutcomeStale(runtimeTask(task.id), runId)) settle();
      pendingNativeSettlements.delete(runId);
    } catch {
      if (!pendingNativeSettlements.has(runId)) {
        logger.warn(`[scheduler] Task ${task.id} settlement pending, will retry without redelivery`);
        pendingNativeSettlements.set(runId, attempt);
      }
    }
  }
  attempt();
}

function recordDispatchFailure(task: ScheduledTask, context: ScheduleExecutionContext, error: unknown): void {
  if (runOutcomeStale(runtimeTask(task.id), context.runId)) return;
  const msg = error instanceof Error ? error.message : String(error);
  if (context.trigger === 'scheduler') logger.error(`[scheduler] Task "${task.name}" failed: ${msg}`);
  const result = markRuntimeRun(task.id, false, msg, undefined, context.runId, { nativePendingLog: context.nativePendingLog });
  const fresh = runtimeTask(task.id) ?? task;
  if (fresh.lastStatus === 'deferred') return;
  emitFailureAlertIfNeeded(fresh, result);
  cleanupIfTaskWasAutoRemoved(task);
  dashboardEventBus.publish({
    type: 'schedule.fired',
    body: { id: task.id, runAt: Date.now(), status: 'error', error: msg },
  });
  emitScheduleFiredHook(task, 'error', error, context.runId);
}

/** Dispatch one already-claimed run and route its outcome into settlement.
 *  Shared by the normal tick and the deferred-retry branch so both paths use
 *  the same error/failure-alert/event behaviour. */
function runClaimedExecution(
  claimedTask: ScheduledTask,
  executionContext: ScheduleExecutionContext,
): void {
  if (executeCallback) {
    const admission = executeCallback(claimedTask, executionContext)
      .then(outcome => settleDispatch(claimedTask, executionContext.runId,
        () => recordDispatchOutcome(claimedTask, executionContext, outcome)))
      .catch(err => settleDispatch(claimedTask, executionContext.runId,
        () => recordDispatchFailure(claimedTask, executionContext, err)));
    inFlightScheduleAdmissions.add(admission);
    void admission.finally(() => { inFlightScheduleAdmissions.delete(admission); });
    return;
  }
  // 回调缺失本身是持续故障：阈值 crossed 时同样要告警，不能把水印静默落库。
  const runResult = markRuntimeRun(
    claimedTask.id,
    false,
    'scheduler execute callback is not initialised',
    undefined,
    executionContext.runId,
  );
  emitFailureAlertIfNeeded(runtimeTask(claimedTask.id) ?? claimedTask, runResult);
}

/**
 * Plan which enabled CRON tasks need their `nextRunAt` recomputed after the
 * effective schedule timezone changed. CRON is the only tz-dependent kind
 * (wall-clock); `interval` is a relative period and `once` is a fixed instant,
 * so both are skipped. Runtime callers also adopt a new zone for an unchanged
 * due instant, allowing the normal catch-up and missed-run logic to decide.
 * Pure (no store writes) → unit-testable; tick() applies the returned plan.
 */
export function planCronRealign(
  tasks: ScheduledTask[],
  belongs: (t: ScheduledTask) => boolean = () => true,
  nowMs = Date.now(),
  context?: CronRealignContext,
): Array<{ id: string; nextRunAt: string }> {
  const updates: Array<{ id: string; nextRunAt: string }> = [];
  for (const task of tasks) {
    if (!task.enabled || task.manualRunRequested || task.parsed.kind !== 'cron') continue;
    if (!belongs(task)) continue;
    // A closing-run retry window parks the task on finalRetryAt; a timezone
    // realign must not move it back onto the regular cron grid inside it.
    const closingRetryAt = task.untilDone?.status === 'open' ? task.untilDone.finalRetryAt : undefined;
    if (closingRetryAt && nowMs < Date.parse(closingRetryAt)) continue;
    // A spring gap can put the original plan off-grid. It is still
    // authoritative in its own zone, even across a restart.
    if (context && !task.nextRunAt && context.mode === 'startup') continue;
    if (context && task.nextRunAt && Number.isFinite(Date.parse(task.nextRunAt))
      && task.nextRunTimeZone === context.timezone) continue;
    const next = context && keepCronPlan(task, context, nowMs)
      ? task.nextRunAt : computeNextRun(task.parsed, undefined, context?.timezone);
    // Adopt the new zone even when a shared instant or startup catch-up stays put.
    if (next && (next !== task.nextRunAt || context)) {
      updates.push({ id: task.id, nextRunAt: next });
    }
  }
  return updates;
}

/** Persist a realign plan AND publish `schedule.updated` per task so the
 *  dashboard aggregator + open web tabs reflect the new nextRunAt (a bare
 *  scheduleStore.updateTask inside the daemon does not reach them on its own). */
function applyCronRealign(tasks: ScheduledTask[], context: CronRealignContext, now: number): void {
  const updates = planCronRealign(tasks, task =>
    taskBelongsToThisDaemon(task) && !(durableScheduleGate && finiteRepeatTimes(task)), now, context);
  const retries = new Map(pendingCronRealigns);
  pendingCronRealigns.clear();
  if (!updates.length) return;
  const originals = new Map(tasks.map(task => [task.id, task]));
  for (const u of updates) {
    const original = originals.get(u.id)!;
    const retry = retries.get(u.id);
    const nextRunAt = retry && retry.timezone === context.timezone && retry.schedule === original.schedule
      && retry.previous === original.nextRunAt && retry.previousZone === original.nextRunTimeZone
      ? retry.nextRunAt : u.nextRunAt;
    try {
      mutateRuntimeTask(u.id, task => ({ ...task, nextRunAt, nextRunTimeZone: context.timezone }));
    } catch (err) {
      pendingCronRealigns.set(u.id, { timezone: context.timezone, schedule: original.schedule,
        previous: original.nextRunAt, previousZone: original.nextRunTimeZone, nextRunAt });
      logger.warn(`[scheduler] cannot realign task ${u.id}, will retry next tick: ${err}`);
      continue;
    }
    dashboardEventBus.publish({ type: 'schedule.updated', body: { id: u.id, patch: { nextRunAt } } });
  }
}

type InterruptedRunOutcome = { success: true } | { success: false; error: string; nativePendingLog?: ScheduleRunLogEntry };

function settleInterruptedScheduleRun(task: ScheduledTask, outcome?: InterruptedRunOutcome): void {
  if (!task.lastRunId) return;
  const runResult = markRuntimeRun(
    task.id,
    outcome?.success ?? false,
    outcome?.success ? undefined : outcome?.error ?? 'schedule run interrupted by daemon restart',
    undefined,
    task.lastRunId,
    { nativePendingLog: outcome?.success ? undefined : outcome?.nativePendingLog },
  );
  emitFailureAlertIfNeeded(runtimeTask(task.id) ?? task, runResult);
}

async function recoverDurableAdmissionRuns(generation = schedulerGeneration): Promise<void> {
  if (isTickGenerationStale(generation)) return;
  const inspect = durableScheduleGate?.inspectOccurrence;
  if (!inspect || durableAdmissionRecoveryRunIds.size === 0) return;
  for (const task of runtimeTasks()) {
    if (isTickGenerationStale(generation)) return;
    const runId = task.lastRunId;
    if (!runId || !durableAdmissionRecoveryRunIds.has(runId)) continue;
    const larkAppId = task.larkAppId ?? ownerAppId ?? scheduleStore.getScheduleScope();
    if (!larkAppId) continue;
    const observed = await inspect.call(durableScheduleGate, {
      task, larkAppId, runId, ...(task.nextRunAt ? { plannedNextRunAt: task.nextRunAt } : {}),
    });
    if (isTickGenerationStale(generation)) return;
    if (observed.kind === 'terminated') {
      mutateRuntimeTask(task.id, current => ({
        ...current,
        enabled: false,
        disabledReason: 'once_completed',
        lastRunId: undefined,
        lastStatus: 'skipped',
        nextRunAt: undefined,
        untilDone: observed.untilDone,
      }));
      durableAdmissionRecoveryRunIds.delete(runId);
      continue;
    }
    if (observed.kind === 'unavailable' || observed.kind === 'not_found') continue;
    if (observed.kind === 'found' && observed.record.admittedAt) {
      settleInterruptedScheduleRun(task);
    } else {
      // No dispatch could have preceded admitOccurrence. Roll back the local
      // claim without consuming repeat/final failure state and re-observe the
      // original occurrence (including its successor winner, when present).
      mutateRuntimeTask(task.id, current => {
        if (current.lastRunId !== runId || current.lastStatus !== 'running') return;
        const released = releaseUntilDoneFinalRun(current, runId);
        return {
          ...released,
          lastRunId: undefined,
          lastStatus: 'skipped',
          lastError: undefined,
          deferredRun: undefined,
          nextRunAt: observed.record.occurrenceRunAt ?? current.nextRunAt,
        };
      });
    }
    durableAdmissionRecoveryRunIds.delete(runId);
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

function runTickWithGeneration(generation: number): Promise<void> {
  if (isTickGenerationStale(generation)) return Promise.resolve();
  if (tickInFlight) return tickInFlight;
  const run = (async () => {
    await flushDurableScheduleSettlements();
    if (isTickGenerationStale(generation)) return;
    await recoverDurableAdmissionRuns(generation);
    if (isTickGenerationStale(generation)) return;
    await tick(generation);
  })().finally(() => {
    if (tickInFlight === run) tickInFlight = null;
  });
  tickInFlight = run;
  return run;
}

export function runSchedulerTickNow(): Promise<void> {
  return runTickWithGeneration(schedulerGeneration);
}

export function startScheduler(options: {
  /** A gateway that waits for delivery may already have durably recorded the
   * exact run's receipt before its final task-state transaction. Never resend. */
  interruptedRun?: (task: ScheduledTask) => InterruptedRunOutcome;
} = {}): void {
  clearSchedulerTimers();
  schedulerGeneration += 1;
  schedulerRunning = false;
  tickInFlight = null;
  const generation = schedulerGeneration;
  const startupTasks = runtimeTasks();
  for (const task of startupTasks) {
    if (!taskBelongsToThisDaemon(task)) continue;
    if (task.deferredRun) {
      // A parked run survives a restart: it is a waiting state, not an
      // interrupted failure. `dispatching` targets may or may not have reached
      // the worker, so they become `ambiguous` and are never auto-replayed;
      // `waiting` targets keep their exact-once retry. The run stays parked
      // under the same runId so recovery cannot mint a second run.
      const recovered = recoverDeferredRunOnStartup(task.id);
      if (task.lastStatus === 'running') {
        // Daemon died between the retry claim and dispatch. Put it back into
        // the waiting state and give the new daemon a settling window.
        mutateRuntimeTask(task.id, current => current.lastRunId === task.lastRunId
          ? { ...current, lastStatus: 'deferred' }
          : undefined);
        rearmDeferredRun(
          task.id,
          task.deferredRun.runId,
          new Date(Date.now() + TICK_INTERVAL_MS).toISOString(),
        );
      }
      if (recovered) {
        logger.warn(`[scheduler] Task "${task.name}" (${task.id}) had an in-flight deferred target; marked ambiguous`);
      }
      continue;
    }
    if (task.lastStatus !== 'running') continue;
    if (durableScheduleGate?.inspectOccurrence && task.lastRunId
      && (finiteRepeatTimes(task) || isUntilDoneFinalRun(task, task.lastRunId))) {
      durableAdmissionRecoveryRunIds.add(task.lastRunId);
      continue;
    }
    // 重启把在途任务对账为失败时，水印也可能在这一步跨过阈值——必须补发告警，
    // 否则 failureAlertSent 已落库而私信永不发出，此后持续真失败也不再 crossed。
    if (task.lastRunId) {
      const outcome = options.interruptedRun?.(task);
      settleDispatch(task, task.lastRunId, () => settleInterruptedScheduleRun(task, outcome));
    }
  }
  // The local task commit and shared settlement are separate durable writes.
  // Re-publish recent terminal lifecycle state after a restart; exact runId
  // lookup makes this idempotent and prevents peers from waiting forever.
  for (const task of runtimeTasks()) {
    if (task.untilDone && task.untilDone.status !== 'open') {
      publishDurableUntilDoneTerminal(task, task.untilDone);
    }
    if (!task.lastRunId || !runHasTerminalOutcome(task, task.lastRunId)) continue;
    publishDurableSettlement(task, task.lastRunId,
      task.lastStatus === 'ok' ? 'ok' : task.lastStatus === 'skipped' ? 'skipped' : 'error',
      { recovery: true });
  }
  const tasks = runtimeTasks();
  const enabled = tasks.filter(t => t.enabled);
  logger.info(`[scheduler] Starting with ${enabled.length}/${tasks.length} enabled tasks (tick every ${TICK_INTERVAL_MS/1000}s)`);

  // Ensure next_run_at exists for all enabled tasks
  for (const task of enabled) {
    if (!task.nextRunAt) {
      const plan = computeRunPlan(task.parsed, task.lastRunAt);
      if (plan.nextRunAt) mutateRuntimeTask(task.id, current => ({ ...current, ...plan }));
    }
  }

  // Startup re-align: if the effective timezone changed while the daemon was
  // STOPPED (config/env edited during downtime), enabled cron tasks' persisted
  // FUTURE nextRunAt is stale (the live-change path in tick() couldn't catch it).
  // Recompute future-dated ones — idempotent when tz is unchanged (same next
  // occurrence). Preserve past-due values for catch-up. For native delivery,
  // also rule out a stale instant from the old zone that just became due
  // during downtime, before the live-change detector could see it.
  const startupNow = Date.now();
  const timezone = scheduleTimeZone();
  applyCronRealign(tasks, { timezone, mode: 'startup' }, startupNow);
  // Seed lastTickTz so the first tick doesn't redundantly re-align what we just did.
  lastTickTz = timezone;

  if (isTickGenerationStale(generation)) return;
  schedulerRunning = true;

  // Run first tick shortly after startup, then on interval
  initialTickTimer = setTimeout(() => {
    initialTickTimer = null;
    if (!schedulerRunning || isTickGenerationStale(generation)) return;
    runTickWithGeneration(generation).catch(err => logger.error(`[scheduler] tick error: ${err.message}`));
  }, 5000);
  tickTimer = setInterval(() => {
    if (!schedulerRunning || isTickGenerationStale(generation)) return;
    runTickWithGeneration(generation).catch(err => logger.error(`[scheduler] tick error: ${err.message}`));
  }, TICK_INTERVAL_MS);
}

export function stopScheduler(): void {
  schedulerRunning = false;
  schedulerGeneration += 1;
  clearSchedulerTimers();
  tickInFlight = null;
  if (pendingCronRealigns.size) {
    try {
      const waiting = runtimeTasks().filter(task => pendingCronRealigns.has(task.id));
      applyCronRealign(waiting, { timezone: scheduleTimeZone(), mode: 'live' }, Date.now());
    } catch (err) {
      logger.warn(`[scheduler] cannot save pending timezone changes at shutdown: ${err}`);
    }
    pendingCronRealigns.clear();
  }
  // Storage can recover between ticks. Give pending native receipts one
  // final settlement attempt while their authority store is still open.
  for (const retry of pendingNativeSettlements.values()) retry();
  pendingNativeSettlements.clear();
  logger.info('[scheduler] Stopped');
}

/** Limit configuration writes, not loading, dispatch or trusted rollback of
 * legacy tasks. The first chat is the primary target, so order matters. */
export function assertScheduleChatTargetLimit(chatIds: readonly string[], previous?: readonly string[]): void {
  if (
    chatIds.length > 5
    && (!previous || chatIds.length !== previous.length || chatIds.some((id, index) => id !== previous[index]))
  ) {
    throw new Error('too_many_target_chats');
  }
}

/** The live turn whose agent created a task, when the creating route holds it. */
export interface ScheduleCreatingTurn { sessionId: string; turnId: string }

let createdObserver: ((task: ScheduledTask, creatingTurn?: ScheduleCreatingTurn) => void) | undefined;

/** Registers the one observer told about every newly created task; the person it runs as is `task.ownerOpenId`. */
export function setScheduleCreatedObserver(observer: typeof createdObserver): void { createdObserver = observer; }

export type { ScheduleOwner };

export function addTask(params: {
  id?: string;
  preconditionRef?: string;
  calendar?: string;
  calendarDayType?: import('../services/work-calendar.js').CalendarDayType;
  name: string;
  schedule: string;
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
  /** Whose identity the task's scheduled turns run as. A human owner lets
   *  daemon-initiated turns authenticate workflow commands as that person (see
   *  scheduled-turn-provenance); an ownerless task runs with no user identity. */
  owner: ScheduleOwner;
  /** See ScheduledTask.ownerAccess: the creator held talk-only access. */
  ownerAccess?: 'talk';
  parsed?: ParsedSchedule;
  repeat?: { times: number | null; completed: number };
  deliver?: 'origin' | 'local' | 'new-topic';
  silent?: boolean;
  resultDelivery?: ScheduleResultDelivery;
  /** See ScheduledTask.followActive. Requires executionPosition 'topic'. */
  followActive?: boolean;
  /** See ScheduledTask.model — per-task CLI model for this task's own runs. */
  model?: string;
  /** See ScheduledTask.reasoningEffort. */
  reasoningEffort?: ScheduleReasoningEffort;
  /** `--until-done`: keep running until marked done or the deadline closes it. */
  untilDone?: UntilDoneConfigInput;
  /** Opt-in owner notifications. */
  notify?: ScheduleNotifyEvent[];
}, audit?: {
  /** Gateway-only group authorization, derived from trusted connection state. */
  nativeGroupRevision?: string;
  /** Server-authoritative live turn that created this direct task (never from a
   *  request body). Recorded in the authority row's target_turn_id column only —
   *  not in the task JSON — and counted against maxTasksPerTurn. */
  directTurn?: { turnId: string; maxTasksPerTurn: number; maxLiveTasksPerOwner?: number };
  /** Internal consent supplied by a verified human creation entry, never by a task body. */
  personalRunAuthorizationActor?: import('./schedule-personal-run-authorization.js').SchedulePersonalRunActor;
  /** The live turn whose agent creates this task; the creation observer reads what that turn published. */
  creatingTurn?: ScheduleCreatingTurn;
}): ScheduledTask {
  assertScheduleAuthorityAvailable();
  if ((audit?.directTurn || audit?.personalRunAuthorizationActor)
    && !(params.larkAppId && authorityStore?.isInitialized(params.larkAppId))) {
    throw new Error('schedule_authority_unavailable');
  }
  const resultDelivery = normalizeScheduleResultDelivery(params.resultDelivery);
  const privateDelivery = isSchedulePrivateDelivery(resultDelivery);
  const targets = privateDelivery ? { chatId: SCHEDULE_PRIVATE_CHAT_ID } : params.chatIds === undefined
    ? { chatId: params.chatId }
    : scheduleStore.normalizeScheduleChatTargets({
        chatId: params.chatId,
        chatIds: params.chatIds,
      });
  assertScheduleChatTargetLimit(targets.chatIds ?? [targets.chatId]);
  const parsed = params.parsed ?? parseSchedule(params.schedule);
  if (resultDelivery && (targets.chatIds?.length ?? 1) > 1) throw new Error('schedule_result_requires_single_execution_chat');
  if (resultDelivery && params.deliver === 'local') throw new Error('schedule_result_local_conflict');
  const calendar = normalizeCalendarBinding(params.calendar);
  const dayType = normalizeCalendarDayType(params.calendarDayType);
  if (!calendar && dayType === 'restday') throw new Error('calendar_required');
  const calendarDayType = calendar && dayType === 'restday' ? dayType : undefined;
  if (calendar && parsed.kind === 'once') throw new Error('calendar_once_unsupported');
  const untilDoneConfig = resolveUntilDoneConfig({
    untilDone: params.untilDone,
    notify: params.notify,
    parsed,
    repeat: params.repeat,
    nowMs: Date.now(),
  });
  const plan = computeRunPlan(parsed);
  if (parsed.kind !== 'once' && plan.nextRunAt === undefined) {
    throw new Error(`invalid_schedule: cannot compute next run for '${params.schedule}'`);
  }
  const executionPosition: ScheduleExecutionPosition = params.executionPosition
    ?? resultDelivery?.position
    ?? (params.deliver === 'new-topic'
      ? 'new-topic'
      : params.scope === 'chat'
        ? 'top-level'
        : params.rootMessageId ? 'topic' : 'top-level');
  if (privateDelivery && executionPosition === 'topic') throw new Error('schedule_private_topic_unsupported');
  if (!privateDelivery && targets.chatId === SCHEDULE_PRIVATE_CHAT_ID) throw new Error('schedule_group_required');
  if (executionPosition === 'topic' && (targets.chatIds?.length ?? 1) > 1) {
    throw new Error('multiple_chats_topic_unsupported');
  }
  // A task's dedicated topic is created inside its own group — spanning
  // multiple groups would make the one-topic-per-task identity ambiguous.
  if (executionPosition === 'task' && (targets.chatIds?.length ?? 1) > 1) {
    throw new Error('multiple_chats_task_unsupported');
  }
  if (executionPosition === 'topic' && !params.rootMessageId?.trim()) {
    throw new Error('topic_root_required');
  }
  // Following the active topic only makes sense when the task lands in a
  // topic at all; at top level / new-topic there is nothing to follow.
  if (params.followActive === true && executionPosition !== 'topic') {
    throw new Error('follow_active_requires_topic');
  }
  const topicTitle = normalizeTopicTitle(params.topicTitle ?? resultDelivery?.topicTitle, {
    executionPosition,
    rootMessageId: executionPosition === 'task' ? undefined : params.rootMessageId,
    silent: params.silent,
    ownerOpenId: params.owner.kind === 'human' ? params.owner.openId : undefined,
  });
  // Task position owns a topic (created lazily by its first fire), so the row
  // is thread-scoped like an explicit topic — but the root only exists after
  // the first fire.
  const scope: 'thread' | 'chat' = executionPosition === 'topic' || executionPosition === 'task' ? 'thread' : 'chat';
  const task = scheduleStore.createTask({
    id: params.id,
    nativeGroupRevision: audit?.nativeGroupRevision,
    preconditionRef: params.preconditionRef,
    calendar,
    calendarDayType,
    name: params.name,
    schedule: params.schedule,
    parsed,
    prompt: params.prompt,
    workingDir: params.workingDir,
    chatId: targets.chatId,
    chatIds: targets.chatIds,
    // Only explicit topic execution keeps a caller root. A task-position root
    // is written back by the first fire / restart recovery, so a root supplied
    // at creation (foreign to this task) must never be persisted.
    rootMessageId: executionPosition === 'topic' ? params.rootMessageId : undefined,
    scope,
    executionPosition,
    topicTitle,
    chatType: params.chatType,
    larkAppId: params.larkAppId,
    creatorChatId: params.creatorChatId,
    creatorRootMessageId: params.creatorRootMessageId,
    creatorLarkAppId: params.creatorLarkAppId,
    owner: params.owner,
    ownerAccess: params.owner.kind === 'human' && params.ownerAccess === 'talk' ? 'talk' : undefined,
    ...plan,
    repeat: params.repeat,
    // Delivery shape is now expressed by scope/rootMessageId. Persist only the
    // local-vs-chat distinction; schedule-store also normalizes legacy values.
    deliver: params.deliver === 'local' ? 'local' : 'origin',
    silent: params.silent,
    resultDelivery,
    followActive: params.followActive === true ? true : undefined,
    model: params.model?.trim() || undefined,
    reasoningEffort: params.reasoningEffort,
    ...untilDoneConfig,
  }, authoritativeCreateFor(params.larkAppId, audit?.directTurn, audit?.personalRunAuthorizationActor));
  logger.info(`[scheduler] Added task "${task.name}" (${task.id}) — ${task.parsed.display}, next: ${task.nextRunAt ?? 'N/A'}`);
  try {
    createdObserver?.(task, audit?.creatingTurn);
  } catch (error) {
    logger.warn(`[scheduler] creation observer failed for task ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return task;
}

/** The `authoritativeCreate` argument of scheduleStore.createTask: commits the
 * candidate to the host authority and projects the committed row. Undefined
 * when `appId` is not enrolled here, where createTask keeps the projection-only
 * path. */
export function authoritativeCreateFor(
  appId: string | undefined,
  directTurn?: { turnId: string; maxTasksPerTurn: number; maxLiveTasksPerOwner?: number },
  personalRunActor?: import('./schedule-personal-run-authorization.js').SchedulePersonalRunActor,
): ((task: ScheduledTask) => ScheduledTask) | undefined {
  assertScheduleAuthorityAvailable();
  return appId && authorityStore?.isInitialized(appId)
    ? candidate => project(authorityStore!.createDirect(candidate, directTurn, personalRunActor))
    : undefined;
}

/** Host-daemon only creation path for a one-shot delegated grant. It validates
 * the same routing invariants as addTask, but commits authority before exposing
 * the JSON projection. */
export function commitDelegatedTask(input: {
  params: Omit<Parameters<typeof addTask>[0], 'owner'> & { id: string; larkAppId: string };
  grantId: string;
  requestHash: string;
  control: DelegatedScheduleControl;
  sourceMessageId: string;
  sourceSessionId: string;
  targetTurnId: string;
  targetGeneration: number;
  maxTasksPerTurn: number;
  /** Narrow same-topic child exception: admit the already verified controller
   * as an exact-turn tool actor while keeping the task itself ownerless. */
  controllerBoundToolIdentity?: boolean;
}): CommitDelegatedScheduleResult {
  assertScheduleAuthorityAvailable();
  if (!authorityStore?.isInitialized(input.params.larkAppId)) {
    throw new Error('schedule_authority_store_unavailable');
  }
  const params = input.params;
  const parsed = params.parsed ?? parseSchedule(params.schedule);
  const targets = scheduleStore.normalizeScheduleChatTargets({
    chatId: params.chatId,
    chatIds: params.chatIds,
  });
  if ((targets.chatIds ?? [targets.chatId]).length !== 1) throw new Error('delegated_schedule_single_chat_only');
  const position = params.executionPosition ?? (params.rootMessageId ? 'topic' : 'top-level');
  if (position !== 'top-level' && position !== 'topic') throw new Error('delegated_schedule_position_denied');
  if (position === 'topic' && !params.rootMessageId?.trim()) throw new Error('topic_root_required');
  if (params.followActive || params.deliver === 'new-topic') throw new Error('delegated_schedule_position_denied');
  if (params.resultDelivery !== undefined) throw new Error('delegated_schedule_result_delivery_denied');
  const controllerBoundToolIdentity = input.controllerBoundToolIdentity === true;
  const scheduleChildGrant = input.grantId.startsWith('schedule-child:');
  if (controllerBoundToolIdentity !== scheduleChildGrant
    || (controllerBoundToolIdentity && (
    !input.control.openId || !input.control.unionId
    || input.control.credentialOpenId !== input.control.openId
    || (input.control.runScopes ?? []).length !== 0
    || input.control.selfManage !== false
  ))) throw new Error('delegated_schedule_controller_binding_invalid');
  const plan = computeRunPlan(parsed);
  if (parsed.kind !== 'once' && plan.nextRunAt === undefined) {
    throw new Error(`invalid_schedule: cannot compute next run for '${params.schedule}'`);
  }
  const createdAt = new Date().toISOString();
  const task: ScheduledTask = {
    id: params.id,
    name: params.name,
    schedule: params.schedule,
    parsed,
    prompt: params.prompt,
    workingDir: params.workingDir,
    chatId: targets.chatId,
    rootMessageId: position === 'topic' ? params.rootMessageId : undefined,
    scope: position === 'topic' ? 'thread' : 'chat',
    executionPosition: position,
    topicTitle: normalizeTopicTitle(params.topicTitle, {
      executionPosition: position,
      rootMessageId: position === 'topic' ? params.rootMessageId : undefined,
      silent: params.silent,
    }),
    chatType: params.chatType,
    larkAppId: params.larkAppId,
    creatorChatId: params.creatorChatId,
    creatorRootMessageId: params.creatorRootMessageId,
    creatorLarkAppId: params.creatorLarkAppId,
    // Every delegated task stays ownerless. A bounded same-topic child may use
    // its controller only as an exact-turn tool actor after a live host check;
    // persisting it here would also grant workflow/schedule mutation authority.
    ownerOpenId: undefined,
    ownerUnionId: undefined,
    enabled: true,
    createdAt,
    ...plan,
    repeat: params.repeat,
    deliver: 'origin',
    silent: params.silent === true ? true : undefined,
    model: params.model?.trim() || undefined,
    reasoningEffort: params.reasoningEffort,
  };
  const result = authorityStore.commitDelegated({
    appId: params.larkAppId,
    grantId: input.grantId,
    requestHash: input.requestHash,
    task,
    control: input.control,
    sourceMessageId: input.sourceMessageId,
    sourceSessionId: input.sourceSessionId,
    targetTurnId: input.targetTurnId,
    targetGeneration: input.targetGeneration,
    maxTasksPerTurn: input.maxTasksPerTurn,
  });
  if (result.ok) project(result.task);
  return result;
}

export function normalizeTopicTitle(
  value: string | undefined,
  options?: {
    executionPosition?: ScheduleExecutionPosition;
    rootMessageId?: string;
    silent?: boolean;
    ownerOpenId?: string;
  },
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const chars = Array.from(trimmed);
  if (chars.length > 200) throw new Error('topic_title_too_long');
  if (options) assertScheduleTopicTitleTemplateValid(trimmed, options);
  return trimmed;
}

export function resolveTaskExecutionPosition(
  task: Pick<ScheduledTask, 'executionPosition' | 'scope' | 'rootMessageId' | 'deliver'>,
): ScheduleExecutionPosition {
  if (task.executionPosition === 'top-level' || task.executionPosition === 'topic' || task.executionPosition === 'new-topic') {
    return task.executionPosition === 'topic' && !task.rootMessageId ? 'top-level' : task.executionPosition;
  }
  // Task position: before the dedicated topic materializes (no root yet) the
  // fire path owns first-fire creation; once the root has been written back,
  // execution rides the ordinary retained-thread branch ('topic').
  if (task.executionPosition === 'task') return task.rootMessageId ? 'topic' : 'task';
  if (task.deliver === 'new-topic') return 'new-topic';
  if (task.scope === 'chat') return 'top-level';
  return task.rootMessageId ? 'topic' : 'top-level';
}

export function removeTask(id: string, expectedFingerprint?: string): boolean {
  const task = runtimeTask(id);
  if (!task) return false;
  assertScheduleTaskGeneration(task, expectedFingerprint);
  const appId = authorityAppId(task.larkAppId);
  const useAuthority = !!(appId && authorityStore?.isInitialized(appId));
  const removed = useAuthority
    ? (expectedFingerprint === undefined
        ? authorityStore!.revoke(appId!, id)
        : authorityStore!.revoke(appId!, id, expectedFingerprint))
    : (expectedFingerprint === undefined
        ? scheduleStore.removeTask(id)
        : scheduleStore.removeTask(id, undefined, expectedFingerprint));
  if (removed && task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
  if (removed && appId && authorityStore?.isInitialized(appId)) {
    try {
      scheduleStore.removeAuthoritativeTaskProjection(id, appId);
    } catch (error) {
      if (!task.nativeGroupRevision) throw error;
      // The gateway has already committed the tombstone. A damaged projection
      // must not prevent history cleanup or keep an in-flight callback alive.
      logger.warn(`[scheduler] Cannot remove stale projection of task ${id}`);
    }
  }
  if (removed) {
    cleanupRemovedTaskSidecars(task);
  }
  return removed;
}

function resumePlan(task: ScheduledTask) {
  if (durableScheduleGate && finiteRepeatTimes(task) && task.nextRunAt) return { nextRunAt: task.nextRunAt };
  const closing = untilDoneResumeNextRunAt(task, Date.now());
  return closing ? { nextRunAt: closing } : computeRunPlan(task.parsed);
}

export function enableTask(id: string, expectedFingerprint?: string): boolean {
  const task = runtimeTask(id);
  if (!task) return false;
  assertScheduleTaskGeneration(task, expectedFingerprint);
  // A finished (done / expired) until-done task is closed for good.
  if (isUntilDoneClosed(task)) return false;
  if (durableScheduleGate && finiteRepeatTimes(task)
    && (task.repeat?.completed ?? 0) >= finiteRepeatTimes(task)!) return false;
  // Repeating resume must not move a pending manual request to a future tick.
  // With an authorization fingerprint even this no-op needs a locked check:
  // otherwise a concurrent transfer+disable could be reported as success.
  if (task.enabled && task.manualRunRequested) {
    if (expectedFingerprint === undefined) return true;
    const appId = authorityAppId(task.larkAppId);
    if (appId && authorityStore?.isInitialized(appId)) {
      return authorityStore.updateTask(appId, id, () => undefined, undefined, expectedFingerprint) !== undefined;
    }
    return scheduleStore.updateTask(id, {}, undefined, expectedFingerprint);
  }
  const plan = resumePlan(task);
  if (!authorityStore) {
    const updates = {
      enabled: true as const, disabledReason: undefined, ...plan, manualRunRequested: undefined,
    };
    if (expectedFingerprint === undefined) scheduleStore.updateTask(id, updates);
    else scheduleStore.updateTask(id, updates, undefined, expectedFingerprint);
    return true;
  }
  mutateRuntimeTask(id, current => ({ ...current,
    enabled: true, disabledReason: undefined, ...plan,
    manualRunRequested: undefined }), undefined, expectedFingerprint);
  return true;
}

export function disableTask(id: string, expectedFingerprint?: string): boolean {
  const task = runtimeTask(id);
  if (!task) return false;
  assertScheduleTaskGeneration(task, expectedFingerprint);
  if (!authorityStore) {
    const updates = { enabled: false as const, disabledReason: 'manual' as const, manualRunRequested: undefined };
    if (expectedFingerprint === undefined) scheduleStore.updateTask(id, updates);
    else scheduleStore.updateTask(id, updates, undefined, expectedFingerprint);
    if (task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
    return true;
  }
  mutateRuntimeTask(id, current => ({ ...current,
    enabled: false, disabledReason: 'manual', manualRunRequested: undefined, manualRunAuthorization: undefined }), undefined, expectedFingerprint);
  if (task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
  return true;
}

export function runTaskNow(id: string, expectedFingerprint?: string): boolean {
  const task = runtimeTask(id);
  if (!task) return false;
  assertScheduleTaskGeneration(task, expectedFingerprint);
  if (task.lastStatus === 'running') return false;
  // Ask the owning daemon to execute ASAP by advancing nextRunAt.  Its tick
  // (< 30s) will pick it up.  Previously we invoked executeCallback inline,
  // which was wrong in multi-bot setups — the callback on this daemon may
  // not even be the right bot for this task.  Inside a closing-run retry
  // window the tick's window gate absorbs the request: the cadence stays
  // parked on the closing retry (unlike runNow, this path cannot bypass
  // the tick, so no separate check is needed here).
  if (!authorityStore) {
    const requested = expectedFingerprint === undefined
      ? scheduleStore.requestRunNow(id)
      : scheduleStore.requestRunNow(id, undefined, undefined, expectedFingerprint);
    if (!requested.ok) return false;
  } else if (!mutateRuntimeTask(id, current => current.lastStatus === 'running'
    ? undefined : { ...current, nextRunAt: new Date().toISOString(), manualRunRequested: true }, undefined, expectedFingerprint)) return false;
  logger.info(`[scheduler] Marked "${task.name}" (${task.id}) for immediate run`);
  return true;
}

/**
 * Whether an edit may record a new creator on this task. Not for a delegated
 * task: it runs as its delegation, never as a creator. Not for a task whose
 * creator was captured under another app either: that open_id belongs to the
 * other app, and rewriting creatorLarkAppId would also move where its creator
 * notices go.
 */
export function taskAcceptsRecordedCreator(id: string, appId?: string): boolean {
  const effectiveAppId = authorityAppId(appId);
  if (effectiveAppId && authorityStore?.isInitialized(effectiveAppId)
    && authorityStore.getRecord(effectiveAppId, id)?.kind === 'delegated') return false;
  const task = runtimeTask(id, appId);
  if (!task) return false;
  return !task.creatorLarkAppId || task.creatorLarkAppId === task.larkAppId;
}

export type ClaimTaskRunAsResult =
  | { ok: true; task: ScheduledTask; previous?: ScheduleRunAsClaim }
  | { ok: false; error: 'not_found' | 'stale' | 'already_claimant'; current?: ScheduleRunAsClaim };

/**
 * Record `claim` as the task's run-as identity (claim card). Compare-and-set
 * on both the authorization generation and claim the clicked card was rendered
 * for, evaluated inside the authority write transaction. A Dashboard creator
 * edit can clear a claim without changing `null` into another claimedAt; the
 * fingerprint keeps that edit from being overwritten after a platform wait.
 */
export function claimTaskRunAs(
  id: string,
  appId: string,
  claim: ScheduleRunAsClaim,
  expectedClaimedAt: string | null,
  expectedFingerprint?: string,
): ClaimTaskRunAsResult {
  assertScheduleAuthorityAvailable();
  let refusal: Extract<ClaimTaskRunAsResult, { ok: false }> | undefined;
  let previous: ScheduleRunAsClaim | undefined;
  const task = mutateRuntimeTask(id, current => {
    const existing = parseScheduleRunAsClaim(current.runAsClaim);
    if ((expectedFingerprint !== undefined && scheduleTaskAuthorizationFingerprint(current) !== expectedFingerprint)
      || (existing?.claimedAt ?? null) !== expectedClaimedAt) {
      refusal = { ok: false, error: 'stale', ...(existing ? { current: existing } : {}) };
      return undefined;
    }
    if (existing?.unionId === claim.unionId) {
      refusal = { ok: false, error: 'already_claimant', current: existing };
      return undefined;
    }
    previous = existing;
    return { ...current, runAsClaim: claim };
  }, appId);
  if (!task) return { ok: false, error: 'not_found' };
  if (refusal) return refusal;
  // No dashboard event: schedule rows carry no identity fields, and the event
  // stream also reaches anonymous public-read viewers.
  return { ok: true, task, ...(previous ? { previous } : {}) };
}

/**
 * Record the union_id of the creator a task already names by open_id. Compare-
 * and-set inside the authority write transaction: it lands only while the task
 * still carries that open_id and no union_id, so it never changes who the task
 * runs as. Returns the stored task, or undefined when nothing was recorded.
 */
export function recordTaskOwnerUnionId(
  id: string,
  appId: string,
  ownerOpenId: string,
  ownerUnionId: string,
): ScheduledTask | undefined {
  assertScheduleAuthorityAvailable();
  let recorded = false;
  const task = mutateRuntimeTask(id, current => {
    if (current.ownerOpenId !== ownerOpenId || current.ownerUnionId) return undefined;
    recorded = true;
    return { ...current, ownerUnionId };
  }, appId);
  return recorded ? task : undefined;
}

/**
 * `botmux schedule done`: close an until-done task. Idempotent — completing a
 * task that is already done is a replay. Only until-done tasks qualify.
 */
export function completeTask(id: string, note?: string): {
  ok: boolean;
  replay?: boolean;
  error?: string;
} {
  assertScheduleAuthorityAvailable();
  const task = runtimeTask(id);
  if (!task) return { ok: false, error: 'not_found' };
  let outcome: ReturnType<typeof completeUntilDone> | undefined;
  mutateRuntimeTask(id, current => {
    outcome = completeUntilDone(current, note, Date.now());
    return outcome.ok && !outcome.replay ? outcome.task : undefined;
  });
  if (!outcome) return { ok: false, error: 'not_found' };
  if (!outcome.ok) return { ok: false, error: outcome.error };
  if (!outcome.replay) {
    publishDurableUntilDoneTerminal(task, outcome.task.untilDone);
    publishDurableSettlement(task, task.lastRunId, 'ok');
    if (task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
    logger.info(`[scheduler] Task "${task.name}" (${task.id}) marked done`);
    dashboardEventBus.publish({
      type: 'schedule.updated',
      body: { id, patch: { enabled: false, untilDone: outcome.task.untilDone } },
    });
  }
  return { ok: true, replay: outcome.replay };
}

/** CLI-side parsing of `--deadline` / `--retry-every`, reusing the schedule
 *  grammar: a deadline is any one-shot schedule (ISO time, "7d", 明天18:00…),
 *  a retry interval any `every …` duration. Throws stable error codes. */
export function parseUntilDoneInput(input: { deadline?: string; retryEvery?: string }): UntilDoneConfigInput {
  const out: UntilDoneConfigInput = {};
  if (input.deadline !== undefined) {
    let parsed: ParsedSchedule;
    try { parsed = parseSchedule(input.deadline); } catch { throw new Error('until_done_deadline_invalid'); }
    if (parsed.kind !== 'once' || !parsed.runAt) throw new Error('until_done_deadline_invalid');
    out.deadline = parsed.runAt;
  }
  if (input.retryEvery !== undefined) {
    let parsed: ParsedSchedule;
    try { parsed = parseSchedule(`every ${input.retryEvery.trim()}`); } catch { throw new Error('until_done_retry_invalid'); }
    if (parsed.kind !== 'interval' || !parsed.minutes) throw new Error('until_done_retry_invalid');
    out.retryMinutes = parsed.minutes;
  }
  return out;
}

export function getNextRun(id: string): Date | null {
  const task = runtimeTask(id);
  if (!task?.nextRunAt) return null;
  return new Date(task.nextRunAt);
}

// ─── Dashboard IPC helpers ──────────────────────────────────────────────────
// Thin {ok, error?}-shaped wrappers used by the web dashboard.  They invoke
// the real scheduler primitives above and additionally publish dashboard
// events so subscribed SSE clients see the state change immediately.

/**
 * Set (`trigger`) or clear (`null`) a task's message trigger. Clearing also
 * drops its bookkeeping, including a queued message. Validation and the
 * creator-identity requirement are the caller's (resolveMessageTriggerForTask).
 */
export function setMessageTrigger(
  id: string,
  trigger: ScheduleMessageTrigger | null,
  appId?: string,
): ScheduledTask | undefined {
  assertScheduleAuthorityAvailable();
  const updated = mutateRuntimeTask(id, current => {
    if (!trigger) return { ...current, messageTrigger: undefined, messageTriggerState: undefined };
    // Keep the fire ledger across edits so re-saving cannot reset a limit or
    // the dedupe window. A queued message was admitted by the old trigger
    // (its group, senders and filters); a changed trigger drops it.
    const state = current.messageTriggerState;
    const sameTrigger = JSON.stringify(current.messageTrigger ?? null) === JSON.stringify(trigger);
    const kept = state && !sameTrigger && state.pending
      ? (state.fires?.length ? { fires: state.fires } : undefined)
      : state;
    if (state?.pending && !kept?.pending) {
      logger.info(`[scheduler] Task ${id}: trigger changed; dropped queued message ${state.pending.messageId}`);
    }
    return { ...current, messageTrigger: trigger, messageTriggerState: kept };
  }, appId);
  if (updated) {
    dashboardEventBus.publish({
      type: 'schedule.updated',
      body: { id, patch: { messageTrigger: updated.messageTrigger ?? null } },
    });
  }
  return updated;
}

/**
 * Fire a task because a matching bot message arrived (see
 * core/schedule-message-trigger.ts). Same claim as runNow — a paused task runs
 * once under a host-issued manual authorization and stays paused — with three
 * differences: the hourly limit / dedupe / one-slot queue are decided in the
 * same authority write as the claim; a run already in flight — including one
 * whose dispatch settled while its turn is still queued or running in the
 * model session (setScheduledTurnOpenProbe) — queues the message instead of
 * failing; and `nextRunAt` is left alone, so a message never
 * moves the task's timed occurrence. Tasks whose settlement would consume or
 * re-plan the timed lifecycle (one-shot, finite repeat, until-done) cannot
 * carry a trigger and are refused here too (messageTriggerLifecycleConflict).
 *
 * Eligibility (state, kind, trigger/group/sender still current, identity,
 * lifecycle) is re-checked against the latest authority row inside the same
 * write that claims the run, for a live message and for a queued one alike.
 *
 * `drainPending` is the tick's re-entry for a queued message; a queued
 * message that is no longer eligible is removed in that write and logged.
 */
export function fireTaskByMessage(
  id: string,
  input: { messageId: string; senderId?: string; chatId?: string; drainPending?: boolean } & MessageTriggerPayload,
  appId?: string,
): MessageTriggerFireResult {
  assertScheduleAuthorityAvailable();
  const task = runtimeTask(id, appId);
  if (!task) return { ok: false, error: 'not_found' };
  if (!executeCallback) return { ok: false, error: 'not_initialised' };
  if (!task.messageTrigger) return { ok: false, error: 'no_trigger' };
  const executionContext = createExecutionContext('message');
  executionContext.triggerMessageId = input.messageId;
  if (input.senderId) executionContext.triggerSenderId = input.senderId;
  const payload = normalizeMessageTriggerPayload(input);
  if (payload.content) executionContext.triggerMessageContent = payload.content;
  if (payload.attachments) executionContext.triggerMessageAttachments = payload.attachments;
  let decision: ReturnType<typeof decideMessageTrigger> | undefined;
  let ineligible: string | undefined;
  const effectiveAppId = authorityAppId(appId) ?? task.larkAppId ?? appId ?? '';
  // Read outside the write: it looks at live sessions, not at the task row.
  const turnOpen = taskTurnStillOpen(task);
  const claimed = mutateRuntimeTask(id, current => {
    if (!current.messageTrigger) return undefined;
    let state = current.messageTriggerState;
    if (input.drainPending) {
      // Already drained (or replaced) by another writer: nothing to do.
      if (state?.pending?.messageId !== input.messageId) return undefined;
      state = { ...state, pending: undefined };
      if (!state.fires?.length) state = undefined;
    }
    // Same eligibility rule as the inbound handler, on the row this write is
    // about to change. A legacy queued message without a stored group is
    // checked against the trigger's own group.
    const record = authorityStore?.getRecord(effectiveAppId, id);
    ineligible = messageTriggerIneligibleReason(
      record ? { state: record.state, kind: record.kind, task: current } : { state: current.enabled ? 'active' : 'paused', task: current },
      effectiveAppId,
      input.chatId ?? current.messageTrigger.chatId,
      input.senderId,
    );
    if (ineligible) return input.drainPending ? { ...current, messageTriggerState: state } : undefined;
    const closingRetryAt = current.untilDone?.status === 'open' ? current.untilDone.finalRetryAt : undefined;
    const running = current.lastStatus === 'running' || !!current.deferredRun || turnOpen
      || (!!closingRetryAt && Date.now() < Date.parse(closingRetryAt));
    // A queued message stays queued while the task is still busy.
    if (input.drainPending && running) return undefined;
    decision = decideMessageTrigger({
      trigger: current.messageTrigger, state, messageId: input.messageId, senderId: input.senderId,
      running, nowMs: Date.now(), payload, chatId: input.chatId,
    });
    if (decision.kind === 'queue') return { ...current, messageTriggerState: decision.state };
    if (decision.kind !== 'fire') {
      // A drained message that can no longer fire (limit reached meanwhile)
      // still leaves the queue; it is logged below.
      return input.drainPending ? { ...current, messageTriggerState: state } : undefined;
    }
    return { ...current, messageTriggerState: decision.state,
      lastRunAt: executionContext.startedAt, lastRunId: executionContext.runId,
      lastStatus: 'running', lastError: undefined, lastDeliveryError: undefined,
      manualRunAuthorization: !current.enabled
        ? { runId: executionContext.runId, turnIds: [] } : undefined,
      manualRunRequested: undefined };
  }, appId);
  if (ineligible) {
    logger.warn(`[scheduler] Task ${task.id} did not fire ${input.drainPending ? 'queued ' : ''}message ${input.messageId}: ${ineligible}`
      + (input.drainPending ? ' (removed from the queue)' : ''));
    return { ok: false, error: 'ineligible', reason: ineligible };
  }
  if (!decision) return { ok: false, error: 'no_trigger' };
  const settled = decision as NonNullable<typeof decision>;
  if (settled.kind === 'duplicate') return { ok: true, outcome: 'duplicate' };
  if (settled.kind === 'queue') {
    logger.info(`[scheduler] Task "${task.name}" (${task.id}) busy; queued message ${input.messageId}`);
    return { ok: true, outcome: 'queued' };
  }
  if (settled.kind === 'rate_limited') {
    if (input.drainPending) logger.warn(`[scheduler] Task ${task.id} dropped queued message ${input.messageId}: ${settled.window} limit reached`);
    return { ok: false, error: 'rate_limited', window: settled.window, max: settled.max };
  }
  if (settled.kind === 'queue_full') return { ok: false, error: 'queue_full' };
  if (!claimed || claimed.lastRunId !== executionContext.runId) return { ok: false, error: 'queue_full' };
  claimed.lastCalendarCheck = manualCalendarCheck(claimed);
  if (claimed.lastCalendarCheck) recordRuntimeCalendarCheck(id, claimed.lastCalendarCheck);
  logger.info(`[scheduler] Task "${claimed.name}" (${claimed.id}) fired by message ${input.messageId}`);
  dispatchClaimedRun(claimed, executionContext);
  return { ok: true, outcome: 'fired', runId: executionContext.runId };
}

/**
 * Fire a scheduled task immediately. Returns ok=false if id not found or the
 * scheduler hasn't been initialised with an executeCallback yet.  Emits a
 * `schedule.fired` event on completion (success, skip or error).
 */
export function runNow(id: string): { ok: boolean; error?: string } {
  const task = runtimeTask(id);
  if (!task) return { ok: false, error: 'not_found' };
  if (!executeCallback) return { ok: false, error: 'not_initialised' };
  // This path dispatches directly, past the tick's closing-window gate — a
  // run-now must not preempt a pending closing retry with a regular turn.
  const closingRetryAt = task.untilDone?.status === 'open' ? task.untilDone.finalRetryAt : undefined;
  if (closingRetryAt && Date.now() < Date.parse(closingRetryAt)) {
    return { ok: false, error: 'closing_retry_window' };
  }
  // A parked run owns the task's consumed occurrence. Run-now must retry that
  // same logical run (same runId and per-target turn ids) instead of minting a
  // new one — a new runId would replay targets that were already dispatched.
  if (task.deferredRun) {
    const deferred = task.deferredRun;
    const claim = claimDeferredRunForDispatch(id, deferred.runId);
    if (!claim.ok) return { ok: false, error: claim.error };
    const claimedTask = claim.task;
    const executionContext: ScheduleExecutionContext = {
      runId: deferred.runId,
      trigger: 'dashboard',
      startedAt: new Date().toISOString(),
    };
    claimedTask.lastCalendarCheck = manualCalendarCheck(claimedTask);
    if (claimedTask.lastCalendarCheck) recordRuntimeCalendarCheck(id, claimedTask.lastCalendarCheck);
    dispatchClaimedRun(claimedTask, executionContext);
    return { ok: true };
  }
  // Bump lastRunAt + nextRunAt synchronously so the upcoming 30s tick won't
  // re-fire the same task while this manual run is still in flight.
  const executionContext = createExecutionContext('dashboard');
  const plan = computeRunPlan(task.parsed, executionContext.startedAt);
  const legacyClaim = !authorityStore ? scheduleStore.claimRun(id, {
    lastRunAt: executionContext.startedAt,
    ...plan,
    lastRunId: executionContext.runId,
  }, undefined, { allowDisabled: true }) : undefined;
  const claimedTask = legacyClaim
    ? (legacyClaim.ok ? legacyClaim.task : undefined)
    : mutateRuntimeTask(id, current => current.lastStatus === 'running'
      ? undefined : { ...current, lastRunAt: executionContext.startedAt,
        ...plan, lastRunId: executionContext.runId,
        ...(current.nativeGroupRevision ? { nativeRunTrigger: 'dashboard' as const } : {}),
        lastStatus: 'running', lastError: undefined, lastDeliveryError: undefined,
        manualRunAuthorization: !current.enabled
          ? { runId: executionContext.runId, turnIds: [] } : undefined,
        manualRunRequested: undefined });
  if (!claimedTask || claimedTask.lastRunId !== executionContext.runId) {
    return { ok: false, error: 'already_running' };
  }
  claimedTask.lastCalendarCheck = manualCalendarCheck(claimedTask);
  if (claimedTask.lastCalendarCheck) recordRuntimeCalendarCheck(id, claimedTask.lastCalendarCheck);
  dispatchClaimedRun(claimedTask, executionContext);
  return { ok: true };
}

/** Fire an already-claimed run without blocking the IPC caller. A synchronous
 *  throw from the callback is coerced into a rejection so the error path always
 *  runs and the client never sees a 500. */
function dispatchClaimedRun(
  claimedTask: ScheduledTask,
  executionContext: ScheduleExecutionContext,
): void {
  void Promise.resolve().then(() => executeCallback!(claimedTask, executionContext)).then(
    outcome => settleDispatch(claimedTask, executionContext.runId,
      () => recordDispatchOutcome(claimedTask, executionContext, outcome)),
    err => settleDispatch(claimedTask, executionContext.runId,
      () => recordDispatchFailure(claimedTask, executionContext, err)),
  );
}

/**
 * Toggle a task's `enabled` flag and persist.  When enabling a task we also
 * recompute `nextRunAt` so the next tick can pick it up.  Emits a
 * `schedule.updated` event.
 */
export function setEnabled(id: string, enabled: boolean): { ok: boolean; error?: string } {
  const task = runtimeTask(id);
  if (!task) return { ok: false, error: 'not_found' };
  if (task.enabled === enabled
    && (enabled || (task.disabledReason === 'manual' && !task.manualRunRequested
      && !task.manualRunAuthorization))) {
    if (!enabled && task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
    return { ok: true };
  }
  if (enabled && isUntilDoneClosed(task)) return { ok: false, error: 'schedule_until_done_closed' };
  if (enabled && durableScheduleGate && finiteRepeatTimes(task)
    && (task.repeat?.completed ?? 0) >= finiteRepeatTimes(task)!) {
    return { ok: false, error: 'schedule_repeat_completed' };
  }
  const nativeChange = task.nativeGroupRevision ? { nativeControlRevision: randomUUID() } : {};
  if (enabled) {
    const plan = resumePlan(task);
    if (!authorityStore) {
      scheduleStore.updateTask(id, {
        enabled: true, disabledReason: undefined, ...plan, manualRunRequested: undefined,
      });
    } else {
      mutateRuntimeTask(id, current => ({ ...current, ...nativeChange,
        enabled: true, disabledReason: undefined, ...plan,
        manualRunRequested: undefined }));
    }
  } else {
    if (!authorityStore) {
      scheduleStore.updateTask(id, { enabled: false, disabledReason: 'manual', manualRunRequested: undefined });
    } else {
      mutateRuntimeTask(id, current => ({ ...current, ...nativeChange,
        enabled: false, disabledReason: 'manual', manualRunRequested: undefined, manualRunAuthorization: undefined }));
    }
    if (task.deferredRun) cancelParkedRunForOperator(task, task.deferredRun.runId);
  }
  dashboardEventBus.publish({
    type: 'schedule.updated',
    body: { id, patch: { enabled } },
  });
  return { ok: true };
}

/**
 * Cycle a task's execution position: retained topic → group top level → fresh
 * topic per run → the task's own dedicated topic → group top level (a
 * materialized dedicated topic starts from the retained-topic state). Silent
 * tasks may use these topic positions with literal titles; dynamic templates
 * are rejected before the position is persisted. The `deliver` response
 * remains for cached clients.
 */
export function toggleDelivery(id: string): {
  ok: boolean;
  error?: string;
  deliver?: 'origin' | 'new-topic';
  executionPosition?: ScheduleExecutionPosition;
} {
  const task = runtimeTask(id);
  if (!task) return { ok: false, error: 'not_found' };
  if (task.deliver === 'local') return { ok: false, error: 'local_not_toggleable' };
  const current = resolveTaskExecutionPosition(task);
  let executionPosition: ScheduleExecutionPosition;
  if (current === 'topic') executionPosition = 'top-level';
  else if (current === 'top-level') executionPosition = 'new-topic';
  else if (current === 'new-topic') {
    // Same multi-chat refusal addTask/updateTask enforce: the dedicated-task
    // position is single-chat only. The body-less delivery toggle is a legacy
    // compatibility route and must not persist 'task' for a multi-chat task —
    // the next fire would run a single-chat dedicated task per target and let
    // them race on the shared rootMessageId.
    const targets = scheduleStore.normalizeScheduleChatTargets({
      chatId: task.chatId,
      chatIds: task.chatIds ?? null,
    });
    if ((targets.chatIds ?? [targets.chatId]).length > 1) {
      return { ok: false, error: 'multiple_chats_task_unsupported' };
    }
    executionPosition = 'task';
  }
  // A dedicated task parks at top level. The retained root is never reused to
  // cycle back into a topic silently — that was the adopt-topic leak.
  else executionPosition = 'top-level';
  if (executionPosition === current) return { ok: false, error: 'topic_root_required' };
  try {
    normalizeTopicTitle(task.topicTitle, {
      executionPosition,
      rootMessageId: executionPosition === 'task' ? undefined : task.rootMessageId,
      silent: task.silent,
      ownerOpenId: task.ownerOpenId,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // 'topic' is never a toggle target; the dedicated-task position owns a
  // (possibly not-yet-materialized) thread, everything else lands in chat.
  const scope: 'chat' | 'thread' = executionPosition === 'task' ? 'thread' : 'chat';
  // Parking at top level clears the retained root bookmark; entering the
  // dedicated-task position also starts rootless even if a stale root lingers
  // (undefined in the store; null in the dashboard event so JSON/SSE caches
  // clear it too) — its own root is written back by the first fire.
  const clearsRoot = executionPosition !== 'new-topic' && task.rootMessageId !== undefined;
  mutateRuntimeTask(id, current => ({ ...current, scope, executionPosition,
    ...(clearsRoot ? { rootMessageId: undefined } : {}) }));
  const deliver = executionPosition === 'new-topic' ? 'new-topic' : 'origin';
  dashboardEventBus.publish({
    type: 'schedule.updated',
    body: { id, patch: clearsRoot ? { scope, executionPosition, rootMessageId: null } : { scope, executionPosition } },
  });
  return { ok: true, deliver, executionPosition };
}

/**
 * Update editable fields of a scheduled task (name, prompt, schedule, silent,
 * execution targets, position and retained topic root).
 * Re-parses the schedule expression and recomputes nextRunAt when the schedule
 * string changes. A legacy `deliver` input is accepted and normalized to
 * `origin` for normal writes. Legacy `deliver:new-topic` still maps to the
 * explicit fresh-topic position for cached clients.
 * Emits a `schedule.updated` event so the dashboard reflects changes live.
 */
export function updateTask(
  id: string,
  updates: {
    name?: string;
    calendar?: string | null;
    calendarDayType?: import('../services/work-calendar.js').CalendarDayType | null;
    prompt?: string;
    schedule?: string;
    deliver?: 'origin' | 'new-topic';
    silent?: boolean;
    resultDelivery?: ScheduleResultDelivery | null;
    executionPosition?: ScheduleExecutionPosition;
    rootMessageId?: string;
    topicTitle?: string;
    followActive?: boolean;
    chatId?: string;
    chatIds?: readonly string[] | null;
    /** `''` / `null` clears the per-task model and falls back to the bot's. */
    model?: string | null;
    reasoningEffort?: ScheduleReasoningEffort | null;
    /** The person who made this edit, already verified and checked against the
     *  bot's access by the caller (Dashboard Feishu login). They become the
     *  task's creator, and any claim from the claim card is dropped: the
     *  claimant agreed to run the task as it was, not as edited. */
    creator?: { openId: string; unionId: string };
  },
  options: { deferEvent?: boolean; nativeGroupRevision?: string } = {},
): {
  ok: boolean;
  error?: string;
  deferredEventPatch?: Record<string, unknown>;
  /** With `creator`: who the task ran as just before this edit, read inside
   *  the same authority write, so a caller that must undo the edit can put
   *  exactly that back. */
  previousRunAs?: Pick<ScheduledTask, 'ownerOpenId' | 'ownerUnionId' | 'runAsClaim' | 'ownerAccess'>;
} {
  const task = runtimeTask(id);
  if (!task) return { ok: false, error: 'not_found' };
  if (updates.creator && !taskAcceptsRecordedCreator(id, task.larkAppId)) {
    return { ok: false, error: 'creator_not_recordable' };
  }

  let calendar: string | undefined;
  try { calendar = updates.calendar === undefined ? task.calendar : normalizeCalendarBinding(updates.calendar); }
  catch { return { ok: false, error: 'invalid_calendar_name' }; }
  let calendarDayType: import('../services/work-calendar.js').CalendarDayType | undefined;
  try {
    const dayType = normalizeCalendarDayType(updates.calendarDayType !== undefined ? updates.calendarDayType : updates.calendar !== undefined && !calendar ? undefined : task.calendarDayType);
    if (!calendar && dayType === 'restday') return { ok: false, error: 'calendar_required' };
    calendarDayType = calendar && dayType === 'restday' ? dayType : undefined;
  } catch { return { ok: false, error: 'invalid_calendar_day_type' }; }
  if (calendar) {
    try {
      // Mirror the main schedule branch's trim-aware change test: the Dashboard
      // submits schedule together with calendar on every edit, so an unchanged
      // legacy invalid schedule must not be re-parsed and block unrelated edits.
      let effectiveParsed = task.parsed;
      if (updates.schedule !== undefined && updates.schedule.trim() !== task.schedule.trim()) {
        effectiveParsed = parseSchedule(updates.schedule);
      }
      if (effectiveParsed.kind === 'once') return { ok: false, error: 'calendar_once_unsupported' };
    } catch (error) {
      return { ok: false, error: `invalid_schedule: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const patch: Record<string, unknown> = {};
  const eventPatch: Record<string, unknown> = {};
  if (updates.calendar !== undefined || updates.calendarDayType !== undefined) {
    patch.calendar = calendar;
    patch.calendarDayType = calendarDayType;
    eventPatch.calendarDayType = calendarDayType ?? null;
    patch.lastCalendarCheck = undefined;
    eventPatch.calendar = calendar ?? null;
    eventPatch.lastCalendarCheck = null;
  }
  if (updates.name !== undefined) patch.name = updates.name;
  if (updates.prompt !== undefined) patch.prompt = updates.prompt;
  if (updates.silent !== undefined) {
    patch.silent = updates.silent === true ? true : undefined;
    eventPatch.silent = updates.silent === true;
  }
  // `null` (and an all-whitespace model) is the documented way to clear the
  // per-task override; `undefined` leaves whatever the task already has.
  if (updates.model !== undefined) {
    patch.model = updates.model?.trim() || undefined;
    // JSON/SSE omit undefined, so clearing must travel as null or a cached
    // dashboard row keeps showing the model the user just removed.
    eventPatch.model = patch.model ?? null;
  }
  if (updates.resultDelivery !== undefined) {
    try { patch.resultDelivery = normalizeScheduleResultDelivery(updates.resultDelivery); }
    catch { return { ok: false, error: 'invalid_schedule_result_delivery' }; }
    eventPatch.resultDelivery = patch.resultDelivery ?? null;
  }
  if (updates.reasoningEffort !== undefined) {
    patch.reasoningEffort = updates.reasoningEffort ?? undefined;
    eventPatch.reasoningEffort = patch.reasoningEffort ?? null;
  }

  const legacyPosition = updates.deliver === 'new-topic'
    ? 'new-topic'
    : undefined;
  const executionPosition = updates.executionPosition ?? legacyPosition ?? updates.resultDelivery?.position;
  let targetUpdate = updates.chatId !== undefined || updates.chatIds !== undefined;
  let targets: scheduleStore.ScheduleChatTargets;
  try {
    targets = targetUpdate
      ? scheduleStore.normalizeScheduleChatTargets({
          chatId: updates.chatId ?? task.chatId,
          chatIds: updates.chatIds !== undefined ? updates.chatIds : null,
        })
      : { chatId: task.chatId, chatIds: task.chatIds };
    if (targetUpdate) {
      assertScheduleChatTargetLimit(targets.chatIds ?? [targets.chatId], task.chatIds ?? [task.chatId]);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // A stored task-position row projects to 'topic' once its first-fire root
  // exists (API projection), but edits must keep the dedicated-task semantics:
  // no user-settable root and the chat-change rule belongs to task, not topic.
  const storedPosition: ScheduleExecutionPosition = task.executionPosition === 'task'
    ? 'task'
    : resolveTaskExecutionPosition(task);
  const finalExecutionPosition = executionPosition ?? updates.resultDelivery?.position ?? storedPosition;
  const finalResultDelivery = updates.resultDelivery === null ? undefined
    : updates.resultDelivery ?? task.resultDelivery;
  const privateDelivery = isSchedulePrivateDelivery(finalResultDelivery);
  if (privateDelivery) {
    targets = { chatId: SCHEDULE_PRIVATE_CHAT_ID };
    targetUpdate = true;
    if (finalExecutionPosition === 'topic') return { ok: false, error: 'schedule_private_topic_unsupported' };
  } else if (targets.chatId === SCHEDULE_PRIVATE_CHAT_ID) {
    if (!finalResultDelivery?.chats.length) return { ok: false, error: 'schedule_group_required' };
    targets = { chatId: finalResultDelivery.chats[0]! };
    targetUpdate = true;
  }
  const targetChatIds = targets.chatIds ?? [targets.chatId];
  if (finalResultDelivery && targetChatIds.length > 1) return { ok: false, error: 'schedule_result_requires_single_execution_chat' };
  if (finalResultDelivery && task.deliver === 'local') return { ok: false, error: 'schedule_result_local_conflict' };
  if (finalExecutionPosition === 'topic' && targetChatIds.length > 1) {
    return { ok: false, error: 'multiple_chats_topic_unsupported' };
  }
  if (finalExecutionPosition === 'task' && targetChatIds.length > 1) {
    return { ok: false, error: 'multiple_chats_task_unsupported' };
  }
  const primaryChatChanged = targetUpdate && targets.chatId !== task.chatId;
  const explicitRootMessageId = updates.rootMessageId?.trim();
  const nextRootMessageId = primaryChatChanged
    ? explicitRootMessageId
    : updates.rootMessageId ?? task.rootMessageId;
  if (finalExecutionPosition === 'topic' && !nextRootMessageId) {
    return { ok: false, error: 'topic_root_required' };
  }
  // A task-position root is owned by the runtime (first fire / restart
  // recovery writeback) — clients may never inject one.
  if (finalExecutionPosition === 'task' && explicitRootMessageId) {
    return { ok: false, error: 'task_root_not_user_settable' };
  }
  // Validate against the root that will actually remain after this patch, not
  // the pre-edit root. Entering task position drops any foreign topic root;
  // moving an already materialized task to another chat drops its old root;
  // an in-place edit of the same task keeps the root it already owns.
  const rootAfterPatch = finalExecutionPosition === 'task'
    ? task.executionPosition === 'task' && !primaryChatChanged
      ? task.rootMessageId?.trim() || undefined
      : undefined
    : nextRootMessageId?.trim() || undefined;
  const nextPosition = finalExecutionPosition;
  const nextFollowActive = updates.followActive ?? task.followActive;
  if (updates.followActive === true && nextPosition !== 'topic') {
    return { ok: false, error: 'follow_active_requires_topic' };
  }
  if (updates.followActive !== undefined) {
    patch.followActive = updates.followActive === true ? true : undefined;
    eventPatch.followActive = updates.followActive === true;
  }
  if (nextFollowActive === true && nextPosition !== 'topic') {
    // Moving a follow-active task away from topic execution drops the flag:
    // there is no topic to follow at top level / new-topic.
    patch.followActive = undefined;
    eventPatch.followActive = false;
  }
  if (targetUpdate) {
    patch.chatId = targets.chatId;
    patch.chatIds = targets.chatIds;
    eventPatch.chatId = targets.chatId;
    // JSON/SSE omit undefined, so null is required to clear a cached prior
    // multi-chat array when an edit collapses back to one target.
    eventPatch.chatIds = targets.chatIds ?? null;
  }
  const topicTitleUpdate = updates.topicTitle ?? updates.resultDelivery?.topicTitle;
  if (
    topicTitleUpdate !== undefined
    || updates.silent !== undefined
    || executionPosition !== undefined
    || targetUpdate
  ) {
    try {
      const normalizedTopicTitle = normalizeTopicTitle(
        topicTitleUpdate !== undefined ? topicTitleUpdate : task.topicTitle,
        {
          executionPosition: finalExecutionPosition,
          rootMessageId: rootAfterPatch,
          silent: updates.silent !== undefined ? updates.silent : task.silent,
          ownerOpenId: task.ownerOpenId,
        },
      );
      if (topicTitleUpdate !== undefined) patch.topicTitle = normalizedTopicTitle;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  // A user-supplied root for a task-position task is rejected above when
  // non-empty; an empty/whitespace patch must not be written either — the
  // first-fire root is runtime-managed.
  if (updates.rootMessageId !== undefined && finalExecutionPosition !== 'task') {
    patch.rootMessageId = updates.rootMessageId;
  }
  if (executionPosition !== undefined) {
    patch.scope = executionPosition === 'topic' || executionPosition === 'task' ? 'thread' : 'chat';
    patch.executionPosition = executionPosition;
    patch.deliver = 'origin';
    if (executionPosition === 'task') {
      // Entering task position from another position drops any foreign root so
      // the first fire creates this task's own topic. Re-saving a task that
      // already owns its materialized root keeps it untouched.
      if (task.executionPosition !== 'task' && task.rootMessageId !== undefined) {
        patch.rootMessageId = undefined;
        eventPatch.rootMessageId = null;
      }
    } else if (executionPosition !== 'topic' && task.rootMessageId !== undefined) {
      // Parking at top level (or fresh topic) clears the retained root bookmark
      // so execution can never silently return to the originating (e.g. adopted)
      // topic — even when the client carries a stale root (dashboard edit form).
      patch.rootMessageId = undefined;
      eventPatch.rootMessageId = null;
    }
  } else if (updates.deliver !== undefined) {
    patch.deliver = 'origin';
  }
  if (primaryChatChanged && finalExecutionPosition !== 'topic' && task.rootMessageId !== undefined) {
    patch.rootMessageId = undefined;
    eventPatch.rootMessageId = null;
  }

  // Re-parse + recompute next run when the schedule expression changes.
  // Compare trimmed forms: a legacy row may carry surrounding whitespace while
  // the PATCH route trims the incoming value; otherwise an unchanged schedule
  // would look "changed" and the new guard would block unrelated field edits.
  if (updates.schedule !== undefined && updates.schedule.trim() !== task.schedule.trim()) {
    let parsed: ParsedSchedule;
    try {
      parsed = parseSchedule(updates.schedule);
    } catch (err) {
      return { ok: false, error: `invalid_schedule: ${err instanceof Error ? err.message : String(err)}` };
    }
    // A claimed run settles against the task as it is when it finishes: a
    // one-shot rule written mid-run would be consumed by the old recurring
    // run, and an until-done settle would overwrite the new nextRunAt. Ask
    // the caller to wait for the run to finish instead.
    if (task.lastStatus === 'running' || task.deferredRun) return { ok: false, error: 'schedule_run_in_flight' };
    // A one-shot time already past would leave an enabled task that never fires.
    if (parsed.kind === 'once' && computeNextRun(parsed) === null) {
      return { ok: false, error: 'schedule_in_past' };
    }
    // Keep the until-done invariants `add` enforces: a retry interval only
    // exists for a one-shot, and a one-shot may not start after the deadline.
    if (task.untilDone?.retryMinutes !== undefined && parsed.kind !== 'once') {
      return { ok: false, error: 'until_done_retry_requires_once' };
    }
    if (task.untilDone?.deadline && parsed.kind === 'once' && parsed.runAt
      && Date.parse(parsed.runAt) > Date.parse(task.untilDone.deadline)) {
      return { ok: false, error: 'until_done_deadline_before_first_run' };
    }
    const plan = computeRunPlan(parsed);
    if (parsed.kind !== 'once' && !plan.nextRunAt) {
      return { ok: false, error: `invalid_schedule: cannot compute next run for '${updates.schedule}'` };
    }
    patch.schedule = updates.schedule;
    patch.parsed = parsed;
    patch.nextRunAt = plan.nextRunAt;
    patch.nextRunTimeZone = plan.nextRunTimeZone;
    patch.cronFoldClaims = undefined;
    patch.manualRunRequested = undefined;
  }

  // Identity fields stay out of `patch`: it doubles as the dashboard event,
  // which anonymous public-read viewers also receive.
  const creatorPatch: Partial<ScheduledTask> = updates.creator
    ? { ownerOpenId: updates.creator.openId, ownerUnionId: updates.creator.unionId, runAsClaim: undefined, ownerAccess: undefined }
    : {};
  let previousRunAs: Pick<ScheduledTask, 'ownerOpenId' | 'ownerUnionId' | 'runAsClaim' | 'ownerAccess'> | undefined;
  if (!mutateRuntimeTask(id, current => {
    if (updates.creator) {
      previousRunAs = { ownerOpenId: current.ownerOpenId, ownerUnionId: current.ownerUnionId,
        runAsClaim: current.runAsClaim, ownerAccess: current.ownerAccess };
    }
    return { ...current, ...patch, ...creatorPatch,
      ...(options.nativeGroupRevision
        ? { nativeGroupRevision: options.nativeGroupRevision, nativeControlRevision: randomUUID() } : {}) };
  })) {
    return { ok: false, error: 'not_found' };
  }
  const publishedPatch = { ...patch, ...eventPatch };
  const identity = previousRunAs ? { previousRunAs } : {};
  if (options.deferEvent) return { ok: true, deferredEventPatch: publishedPatch, ...identity };
  publishScheduleTaskUpdated(id, publishedPatch);
  return { ok: true, ...identity };
}

/** Publish a task patch after a compound configuration operation has fully
 * committed. Keeping this separate lets the protected-precondition wrapper
 * roll back its task row without first exposing a transient target change. */
export function publishScheduleTaskUpdated(
  id: string,
  patch: Record<string, unknown>,
): void {
  dashboardEventBus.publish({
    type: 'schedule.updated',
    body: { id, patch },
  });
}

/**
 * Delete a scheduled task. Emits a `schedule.deleted` event so the dashboard
 * drops the row immediately without waiting for the next poll.
 */
export function removeTaskForDashboard(id: string): { ok: boolean; error?: string } {
  if (!removeTask(id)) return { ok: false, error: 'not_found' };
  dashboardEventBus.publish({
    type: 'schedule.deleted',
    body: { id },
  });
  return { ok: true };
}
