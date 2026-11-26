/** Host policy for authenticated Saved Workflow human gates. Never changes a DAG. */
import type { BotConfig } from '../../bot-registry.js';
import { isInboundMessageTurnId } from '../../core/workflow-event-turn.js';
import { parseScheduledTurnId } from '../../core/scheduled-turn-provenance.js';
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
  if (!validTurn || !origin.ownerOpenId?.trim() || !origin.sessionId?.trim()
    || origin.larkAppId !== bot.larkAppId || origin.larkAppId !== binding.larkAppId
    || origin.chatId !== binding.chatId || origin.sessionId !== binding.sessionId
    || origin.ownerOpenId !== binding.ownerOpenId) return undefined;
  return { ...origin, policy: 'workflowAutoApproveHumanGates' };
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
