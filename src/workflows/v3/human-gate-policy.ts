/** Host policy for authenticated Saved Workflow human gates. Never changes a DAG. */
import type { BotConfig } from '../../bot-registry.js';
import { isInboundMessageTurnId } from '../../core/workflow-event-turn.js';
import { authorizeScheduledTurn, parseScheduledTurnId } from '../../core/scheduled-turn-provenance.js';
import { isAutoCompletedSchedule } from '../../services/schedule-until-done.js';
import type { ScheduledTask } from '../../types.js';
import type { ScheduleExecutionSession } from '../../core/schedule-execution-target.js';
import type { V3WorkflowGateApproval, V3WorkflowGateOrigin } from './event-contract.js';
import type { RunChatBinding } from './grill-state.js';
import type { StoredEvent } from './journal.js';

export function workflowGateApproval(
  bot: Pick<BotConfig, 'larkAppId' | 'workflowAutoApproveHumanGates'> | undefined,
  origin: V3WorkflowGateOrigin | undefined,
  binding: RunChatBinding | undefined,
): V3WorkflowGateApproval | undefined {
  if (bot?.workflowAutoApproveHumanGates !== true || !origin || !binding) return undefined;
  const validTurn = origin.kind === 'scheduled'
    ? !!origin.taskId && parseScheduledTurnId(origin.turnId) === origin.taskId
    : origin.kind === 'chat' && typeof origin.turnId === 'string' && isInboundMessageTurnId(origin.turnId);
  // Relay and scheduled turns always carry a live-session binding. A daemon-
  // authenticated direct IM command may have no session at all; both sides must
  // then omit it. Never allow a one-sided or blank session substitution.
  const sessionBound = origin.kind === 'scheduled'
    ? !!origin.sessionId?.trim() && origin.sessionId === binding?.sessionId
    : origin.sessionId === binding?.sessionId
      && (origin.sessionId === undefined || !!origin.sessionId.trim());
  if (!validTurn || !origin.ownerOpenId?.trim() || !sessionBound
    || origin.larkAppId !== bot.larkAppId || origin.larkAppId !== binding?.larkAppId
    || origin.chatId !== binding?.chatId
    || origin.ownerOpenId !== binding?.ownerOpenId) return undefined;
  return { ...origin, policy: 'workflowAutoApproveHumanGates' };
}

export interface WorkflowGateActorDeps {
  canOperate: (larkAppId: string, chatId: string, ownerOpenId: string) => boolean;
  loadScheduledTask: (larkAppId: string, taskId: string) => ScheduledTask | undefined;
  loadExecutionSession?: (sessionId: string) => ScheduleExecutionSession | undefined;
}

/** Production live-authority check for every automatic gate decision. */
export function authorizeWorkflowGateActor(
  approval: V3WorkflowGateApproval,
  deps: WorkflowGateActorDeps,
): boolean {
  if (approval.kind === 'chat') {
    return deps.canOperate(approval.larkAppId, approval.chatId, approval.ownerOpenId);
  }
  const task = deps.loadScheduledTask(approval.larkAppId, approval.taskId);
  // Only an auto-completed one-shot may outlive its originating CLI turn.
  // Paused/manual records need their ordinary human approval path instead of a
  // constant-true liveness claim after scheduler settlement.
  if (!task || (task.enabled === false && !isAutoCompletedSchedule(task))) return false;
  const auth = authorizeScheduledTurn({
    turnId: approval.turnId,
    loadTask: () => task,
    sessionLarkAppId: approval.larkAppId,
    sessionChatId: approval.chatId,
    executionSession: approval.sessionId ? deps.loadExecutionSession?.(approval.sessionId) : undefined,
    // Use the same registry predicate as card/chat authorization. In particular
    // resolvedBlockedUsers must veto before the open-Bot fallback.
    isOwnerAllowed: (appId, owner) => deps.canOperate(appId, approval.chatId, owner),
    isScheduledTurnLive: turnId => turnId === approval.turnId,
  });
  return !('error' in auth) && auth.ownerOpenId === approval.ownerOpenId;
}

/** Only the initial, daemon-authenticated start can opt a run in. A later
 * /start cannot opt in an existing run, nor change an earlier actor. */
export function workflowGateApprovalFromEvents(
  events: readonly StoredEvent[],
  bot: Pick<BotConfig, 'larkAppId' | 'workflowAutoApproveHumanGates'> | undefined,
  binding: RunChatBinding | undefined,
): V3WorkflowGateApproval | undefined {
  const starts = events.filter(event => event.type === 'runStarted');
  if (starts.length !== 1) return undefined;
  const approval = starts[0]!.workflowGateApproval;
  if (approval?.policy !== 'workflowAutoApproveHumanGates') return undefined;
  return workflowGateApproval(bot, approval, binding);
}
