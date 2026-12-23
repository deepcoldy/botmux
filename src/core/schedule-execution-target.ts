import { effectiveScheduleChatIds } from '../services/schedule-store.js';
import { isSchedulePrivateDelivery, privateScheduleExecutionMatches } from './schedule-result-targets.js';
import type { ScheduledTask, Session } from '../types.js';
import { parseScheduledTurnId } from './scheduled-turn-id.js';

export type ScheduleExecutionSession = Partial<Pick<Session, 'chatId' | 'larkAppId' | 'scheduledRun' | 'scheduledRuns'>>;

/** Only the host-recorded continuation and its exact original occurrence may
 * share an execution anchor. A task prefix or a model-supplied turn is insufficient. */
export function scheduledExecutionAnchorTurnId(session: ScheduleExecutionSession | undefined, turnId: string): string {
  const run = session?.scheduledRuns?.[turnId]
    ?? (session?.scheduledRun?.turnId === turnId ? session.scheduledRun : undefined);
  const rootId = run?.recoveryOfTurnId;
  const root = rootId ? session?.scheduledRuns?.[rootId]
    ?? (session?.scheduledRun?.turnId === rootId ? session.scheduledRun : undefined) : undefined;
  if (!run || !rootId || !root || run.turnId !== turnId || root.turnId !== rootId
    || !run.runId || run.runId !== root.runId || run.taskId !== root.taskId
    || parseScheduledTurnId(turnId) !== run.taskId || parseScheduledTurnId(rootId) !== run.taskId) return turnId;
  return rootId;
}

/** A virtual execution conversation binds the exact task/turn; ordinary tasks
 * retain their configured chat list. Bot/owner checks remain with the caller. */
export function scheduledTaskExecutionChatMatches(task: ScheduledTask, chatId: string, turnId: string,
  session?: ScheduleExecutionSession): boolean {
  if (isSchedulePrivateDelivery(task.resultDelivery)) {
    if (privateScheduleExecutionMatches(task, chatId, turnId)) return true;
    if (!session || session.chatId !== chatId || (task.larkAppId && session.larkAppId !== task.larkAppId)) return false;
    const originalTurnId = scheduledExecutionAnchorTurnId(session, turnId);
    return originalTurnId !== turnId && privateScheduleExecutionMatches(task, chatId, originalTurnId);
  }
  try { return effectiveScheduleChatIds(task).includes(chatId); }
  catch { return false; }
}
