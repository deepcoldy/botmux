import { computeInputHash } from '../utils/canonical-input-hash.js';
import type { ScheduledTask } from '../types.js';
import { backgroundAuthorityKey } from './background-execution-policy.js';
import { scheduledTaskRunAs } from './schedule-run-as.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';
import { isTalkerScheduledTask } from './schedule-talker.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';

export interface SchedulePersonalRunActor {
  larkAppId: string;
  openId: string;
  unionId: string;
}
export interface SchedulePersonalRunAuthorizationSnapshot {
  enabled: boolean;
  revision: string | null;
  taskKey: string;
}
export interface SchedulePersonalRunAuthorizationUpdate {
  enabled: boolean;
  actor?: SchedulePersonalRunActor;
  taskKey: string;
  expectedRevision: string | null;
}

export function isSchedulePersonalRunAuthorizationRevision(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}

/** Bind consent to work, destinations and the creator/claimant, rather than
 * volatile counters or the topic root materialized by a task-position run. */
export function schedulePersonalRunAuthorizationTaskKey(task: ScheduledTask): string {
  return computeInputHash({ authority: backgroundAuthorityKey(task), createdAt: task.createdAt,
    topicRoot: !task.followActive && (task.executionPosition === 'topic'
      || !task.executionPosition && task.scope === 'thread') ? task.rootMessageId : undefined,
    preconditionRef: task.preconditionRef, model: task.model, reasoningEffort: task.reasoningEffort,
    repeatTimes: task.repeat?.times,
    untilDone: task.untilDone ? { deadline: task.untilDone.deadline, retryMinutes: task.untilDone.retryMinutes } : undefined,
    deliver: task.deliver, silent: task.silent, resultDelivery: task.resultDelivery, topicTitle: task.topicTitle, messageTrigger: task.messageTrigger });
}

export type SchedulePersonalRunAuthorizationReason = 'dashboard_person_required' | 'cannot_operate'
  | 'different_execution_person' | 'no_execution_person' | 'execution_open_id_unresolved'
  | 'unsupported_mode' | 'delegated_task' | 'talker_task';
export interface SchedulePersonalRunAuthorizationView extends SchedulePersonalRunAuthorizationSnapshot {
  canEnable: boolean;
  canDisable: boolean;
  reason?: SchedulePersonalRunAuthorizationReason;
}

/** The ordinary-task entry offers grants only in mixed mode, and still lets
 * operators retire an existing grant after the bot changes modes. */
export function schedulePersonalRunAuthorizationMode(record: ScheduleAuthorityRecord | undefined,
  policy: TriggerUserAuthConfig | null | undefined): 'mixed' | 'revoke-only' | undefined {
  if (!record || record.state === 'revoked' || record.kind === 'delegated') return;
  // Talk-only tasks never acquire persistent run scopes. Keep only a cleanup
  // entry for rows written before that invariant was enforced.
  if (isTalkerScheduledTask(record.task)) {
    return record.personalRunAuthorizationStoredEnabled ? 'revoke-only' : undefined;
  }
  if (bytecloudBrokerEnabled(policy)) return 'mixed';
  return record.runScopes.includes('bytedcli') || record.personalRunAuthorizationStoredEnabled ? 'revoke-only' : undefined;
}
export interface SchedulePersonalRunAuthorizationDependencies {
  appId: string;
  record(id: string): ScheduleAuthorityRecord | undefined;
  snapshot(id: string): SchedulePersonalRunAuthorizationSnapshot | undefined;
  update(id: string, input: SchedulePersonalRunAuthorizationUpdate): SchedulePersonalRunAuthorizationSnapshot;
  policy(): TriggerUserAuthConfig | null | undefined;
  resolveActor(): Promise<{ ok: true; actor: SchedulePersonalRunActor }
    | { ok: false; reason: 'dashboard_person_required' | 'cannot_operate' }>;
}
type ActorResolution = Awaited<ReturnType<SchedulePersonalRunAuthorizationDependencies['resolveActor']>>;
export type SchedulePersonalRunAuthorizationResult = { status: number; body:
  { ok: true; authorization: SchedulePersonalRunAuthorizationView } | { ok: false; error: string } };
const failure = (status: number, error: string): SchedulePersonalRunAuthorizationResult => ({ status, body: { ok: false, error } });

function view(snapshot: SchedulePersonalRunAuthorizationSnapshot, record: ScheduleAuthorityRecord,
  deps: SchedulePersonalRunAuthorizationDependencies, person: ActorResolution): SchedulePersonalRunAuthorizationView {
  const runAs = scheduledTaskRunAs(record.task, deps.appId);
  const reason: SchedulePersonalRunAuthorizationReason | undefined = record.kind === 'delegated' ? 'delegated_task'
    : isTalkerScheduledTask(record.task) ? 'talker_task'
      : !bytecloudBrokerEnabled(deps.policy()) ? 'unsupported_mode'
        : !runAs || runAs.larkAppId !== deps.appId ? 'no_execution_person'
          : !runAs.openId ? 'execution_open_id_unresolved'
            : !person.ok ? person.reason
              : person.actor.larkAppId !== deps.appId || person.actor.unionId !== runAs.unionId
                || person.actor.openId !== runAs.openId ? 'different_execution_person' : undefined;
  return { ...snapshot, canEnable: reason === undefined,
    canDisable: record.kind !== 'delegated' && record.personalRunAuthorizationStoredEnabled === true,
    ...(reason ? { reason } : {}) };
}

/** This service is called only after the host management channel authenticates
 * the request. A Dashboard bearer token alone never supplies a human actor. */
export async function readSchedulePersonalRunAuthorization(id: string, deps: SchedulePersonalRunAuthorizationDependencies):
  Promise<SchedulePersonalRunAuthorizationResult> {
  const initial = deps.record(id);
  if (!initial || initial.state === 'revoked') return failure(404, 'unknown_schedule');
  const person = await deps.resolveActor();
  const current = deps.record(id), snapshot = deps.snapshot(id);
  if (!current || current.state === 'revoked' || !snapshot) return failure(404, 'unknown_schedule');
  return { status: 200, body: { ok: true, authorization: view(snapshot, current, deps, person) } };
}

export async function updateSchedulePersonalRunAuthorization(id: string, raw: unknown,
  deps: SchedulePersonalRunAuthorizationDependencies): Promise<SchedulePersonalRunAuthorizationResult> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    return failure(400, 'schedule_personal_auth_invalid');
  }
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some(key => !['enabled', 'taskKey', 'revision'].includes(key))
    || typeof body.enabled !== 'boolean' || typeof body.taskKey !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(body.taskKey)
    || !isSchedulePersonalRunAuthorizationRevision(body.revision)) {
    return failure(400, 'schedule_personal_auth_invalid');
  }
  const record = deps.record(id);
  if (!record || record.state === 'revoked') return failure(404, 'unknown_schedule');
  if (record.kind === 'delegated') return failure(403, 'delegated_task');
  if (body.enabled && isTalkerScheduledTask(record.task)) return failure(403, 'talker_task');
  const runAs = body.enabled ? scheduledTaskRunAs(record.task, deps.appId) : undefined;
  if (body.enabled && runAs?.larkAppId === deps.appId && !runAs.openId) {
    return failure(403, 'execution_open_id_unresolved');
  }
  const person: ActorResolution = body.enabled ? await deps.resolveActor() : { ok: false, reason: 'dashboard_person_required' };
  if (body.enabled && !person.ok) return failure(403, person.reason);
  if (body.enabled && !bytecloudBrokerEnabled(deps.policy())) return failure(403, 'unsupported_mode');
  try {
    const snapshot = deps.update(id, { enabled: body.enabled, taskKey: body.taskKey,
      expectedRevision: body.revision, ...(person.ok ? { actor: person.actor } : {}) });
    const current = deps.record(id);
    if (!current || current.state === 'revoked') return failure(404, 'unknown_schedule');
    return { status: 200, body: { ok: true, authorization: view(snapshot, current, deps, person) } };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    return failure(code === 'schedule_personal_auth_stale' ? 409 : code === 'unknown_schedule' ? 404
      : ['schedule_personal_auth_person_mismatch', 'schedule_personal_auth_talker', 'execution_open_id_unresolved'].includes(code) ? 403
        : code === 'schedule_personal_auth_invalid' ? 400 : 500,
    ['schedule_personal_auth_stale', 'unknown_schedule', 'schedule_personal_auth_person_mismatch',
      'schedule_personal_auth_talker', 'execution_open_id_unresolved', 'schedule_personal_auth_invalid'].includes(code)
      ? code : 'schedule_personal_auth_failed');
  }
}
