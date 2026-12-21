/**
 * Bot-turn follow-up: a host-registered service authority letting a bot that
 * was woken by ANOTHER bot (a report, a relay reply, a review result) schedule
 * one bounded wake-up for itself.
 *
 * Why it exists: a bot-authored turn cannot satisfy the direct-human creator
 * rule, and the cross-bot `schedule:create` capability only exists on the one
 * dispatch turn that carried it. A turn opened by an ordinary bot message has
 * no capability at all, so the bot could not even remind itself later.
 *
 * Why it does not reopen what those rules guard:
 * - It never turns the bot into a person. The task is ownerless delegated
 *   authority that runs anonymously: no personal tool credentials, no
 *   persistent run scopes, no self-management, no schedule/workflow mutation.
 *   Managed identity isolation only: native mode presents a delegated task's
 *   controller as the run's current actor, so creation and native admission
 *   both refuse a follow-up there.
 * - It cannot fan out or chain on its own. One-shot only, inside a bounded
 *   horizon, a small per-turn quota, and its own scheduled turn is a delegated
 *   parent, so the child one-shot rule refuses any descendant. (Two granted
 *   bots messaging each other can still relay a slow linear chain; see the ADR.)
 * - It cannot reach anywhere the bot is not already talking. Same bot, same
 *   chat, the current topic (or the chat top level), and exactly the session's
 *   working directory.
 * - A person stays accountable. The host names the controller; creation and
 *   every run re-check that they are still a bot administrator and a member of
 *   the chat, and that the grant still exists unchanged.
 * - It is matched only on the authenticated bot sender of the live turn. A
 *   person's turn, a scheduled turn, a recovery continuation or a turn whose
 *   sender type is unknown never qualifies.
 */
import type { ScheduleBotTurnFollowUpGrant, ScheduleDelegationGlobalConfig } from '../global-config.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';
import type { ParsedSchedule, ScheduleExecutionPosition, TrustedCaller } from '../types.js';

const GRANT_ID_PREFIX = 'bot-turn:';

export type ScheduleBotTurnFollowUpError =
  | 'schedule_bot_turn_follow_up_disabled'
  | 'schedule_bot_turn_follow_up_scope_invalid'
  | 'schedule_bot_turn_follow_up_requires_once'
  | 'schedule_bot_turn_follow_up_in_past'
  | 'schedule_bot_turn_follow_up_horizon_exceeded';

export function isScheduleBotTurnFollowUpGrant(raw: unknown): raw is ScheduleBotTurnFollowUpGrant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const g = raw as Record<string, unknown>;
  return typeof g.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(g.id)
    && typeof g.controllerUnionId === 'string' && /^on_[A-Za-z0-9_-]{1,128}$/.test(g.controllerUnionId)
    && Array.isArray(g.appIds) && g.appIds.length > 0
    && g.appIds.every(id => typeof id === 'string' && /^cli_[A-Za-z0-9_-]{1,128}$/.test(id));
}

/** Known fields only, with repeated app ids collapsed. */
export function canonicalScheduleBotTurnFollowUpGrant(g: ScheduleBotTurnFollowUpGrant): ScheduleBotTurnFollowUpGrant {
  return { id: g.id, appIds: [...new Set(g.appIds)], controllerUnionId: g.controllerUnionId };
}

/** The single grant covering `appId`. Two grants naming the same bot are
 *  ambiguous about who is accountable, so neither applies. */
export function matchingScheduleBotTurnFollowUpGrant(
  policy: ScheduleDelegationGlobalConfig | undefined,
  appId: string,
): ScheduleBotTurnFollowUpGrant | undefined {
  if (!policy || policy.runEnabled === false) return undefined;
  const matches = (policy.botTurnFollowUpGrants ?? []).filter(g => g.appIds.includes(appId));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Only an inbound message from a bot, observed by this very app, opens a turn
 *  this grant may serve. `senderType` absent means unknown, never a bot. */
export function isBotAuthoredTurnCaller(caller: TrustedCaller | undefined, appId: string): boolean {
  return caller?.senderType === 'bot'
    && caller.source === undefined
    && caller.observedByListener !== true
    && caller.requestLarkAppId === appId;
}

export interface ScheduleBotTurnFollowUpRequest {
  chatId: string;
  rootMessageId?: string;
  workingDir: string;
  larkAppId?: string;
  executionPosition?: ScheduleExecutionPosition;
  deliver?: 'origin' | 'local' | 'new-topic';
  resultDelivery?: unknown;
  followActive?: boolean;
  topicTitle?: string;
  calendar?: string | null;
  calendarDayType?: 'workday' | 'restday';
  untilDone?: unknown;
  notify?: unknown;
}

export type ScheduleBotTurnFollowUpDecision =
  | { ok: true; value: { grant: ScheduleBotTurnFollowUpGrant; runAtMs: number; maxTasksPerTurn: number } }
  | { ok: false; error: ScheduleBotTurnFollowUpError };

/**
 * The complete non-identity decision for one follow-up request. Deterministic,
 * so the route can run it before the controller lookups and again right before
 * commit with a fresh policy. The caller still proves the live bot-authored
 * turn, resolves the controller and checks administrator and membership.
 *
 * `rootMessageId` is the topic of the current turn (undefined at the chat top
 * level); `workingDir` is the session's canonical working directory.
 */
export function validateScheduleBotTurnFollowUp(input: {
  policy: ScheduleDelegationGlobalConfig | undefined;
  task: ScheduleBotTurnFollowUpRequest;
  parsed: ParsedSchedule;
  larkAppId: string;
  chatId: string;
  rootMessageId: string | undefined;
  workingDir: string;
  nowMs: number;
}): ScheduleBotTurnFollowUpDecision {
  const policy = input.policy;
  const grant = matchingScheduleBotTurnFollowUpGrant(policy, input.larkAppId);
  if (!policy || !grant) return { ok: false, error: 'schedule_bot_turn_follow_up_disabled' };
  const task = input.task;
  const position = task.executionPosition;
  const placementHolds = position === 'topic'
    ? !!input.rootMessageId && task.rootMessageId === input.rootMessageId
    : position === 'top-level' && task.rootMessageId === undefined;
  if (!placementHolds
    || task.larkAppId !== input.larkAppId
    || task.chatId !== input.chatId
    || !input.workingDir
    || task.workingDir !== input.workingDir
    || (task.deliver !== undefined && task.deliver !== 'origin')
    || task.resultDelivery !== undefined
    || task.followActive === true
    || task.topicTitle !== undefined
    || task.calendar !== undefined
    || task.calendarDayType !== undefined
    || task.untilDone !== undefined
    || task.notify !== undefined) {
    return { ok: false, error: 'schedule_bot_turn_follow_up_scope_invalid' };
  }
  if (input.parsed.kind !== 'once' || typeof input.parsed.runAt !== 'string') {
    return { ok: false, error: 'schedule_bot_turn_follow_up_requires_once' };
  }
  const runAtMs = Date.parse(input.parsed.runAt);
  if (!Number.isFinite(runAtMs) || runAtMs <= input.nowMs) {
    return { ok: false, error: 'schedule_bot_turn_follow_up_in_past' };
  }
  // Limits come normalized from the config reader; a policy without them is
  // not one the host wrote, so it grants nothing.
  const maxDelayMinutes = policy.botTurnFollowUpMaxDelayMinutes;
  const maxTasksPerTurn = policy.botTurnFollowUpMaxTasksPerTurn;
  if (typeof maxDelayMinutes !== 'number' || typeof maxTasksPerTurn !== 'number') {
    return { ok: false, error: 'schedule_bot_turn_follow_up_disabled' };
  }
  if (runAtMs - input.nowMs > maxDelayMinutes * 60_000) {
    return { ok: false, error: 'schedule_bot_turn_follow_up_horizon_exceeded' };
  }
  return { ok: true, value: { grant, runAtMs, maxTasksPerTurn } };
}

/** Authority-store grant id: grant, session and the exact live turn. The
 *  store's per-grant count therefore bounds tasks per turn, and an identical
 *  retry in the same turn replays the same task. */
export function scheduleBotTurnFollowUpGrantId(grantId: string, sessionId: string, turnId: string): string {
  return `${GRANT_ID_PREFIX}${grantId}:${sessionId}:${turnId}`;
}

export function isScheduleBotTurnFollowUpRecord(record: Pick<ScheduleAuthorityRecord, 'grantId'>): boolean {
  return record.grantId?.startsWith(GRANT_ID_PREFIX) === true;
}

/** Revalidate a committed follow-up against the current host policy: the same
 *  grant must still cover this bot with the same controller, and the record
 *  must still carry no run scopes or self-management. */
export function assertScheduleBotTurnFollowUpGrantActive(
  record: ScheduleAuthorityRecord,
  policy: ScheduleDelegationGlobalConfig | undefined,
): void {
  if (!isScheduleBotTurnFollowUpRecord(record)) return;
  const grantId = record.grantId!.slice(GRANT_ID_PREFIX.length).split(':')[0];
  const grant = matchingScheduleBotTurnFollowUpGrant(policy, record.task.larkAppId ?? '');
  if (record.kind !== 'delegated' || !grant || grant.id !== grantId
    || grant.controllerUnionId !== record.controlUnionId
    || record.runScopes.length || record.selfManage) {
    throw new Error('schedule bot-turn follow-up grant is revoked or out of scope');
  }
}
