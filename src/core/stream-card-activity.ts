import type { ActivityCardLabel } from '../im/lark/card-builder.js';
import { t, type Locale } from '../i18n/index.js';
import type { DaemonSession } from './types.js';
import { sessionExecutionActivity, sessionExecutionSource } from './session-execution-activity.js';
import { isActiveTurnSilentSchedule } from './silent-schedule-turns.js';
import { composeSessionQueueState } from './session-queue-state.js';
import type { ExecutionActivity } from './execution-activity.js';
import { isRemoteCliId } from './remote-cli-ids.js';

/** Read only the live execution's timing. Never expose input, tool output or a stale turn's notes. */
export function codexAppExecutionLine(
  ds: DaemonSession, locale: Locale, target?: { turnId: string; dispatchAttempt?: number },
): string | undefined {
  if (ds.session.dutyPrivateTranscript || ds.lastScreenStatusFromSuppressedFrame || isActiveTurnSilentSchedule(ds, ds.lastScreenStatus)) return;
  const source = sessionExecutionSource(ds);
  if (target && (target.turnId !== source?.turnId || target.dispatchAttempt !== source.dispatchAttempt)) return;
  const activity = sessionExecutionActivity(ds);
  const queue = composeSessionQueueState(ds);
  const parts: string[] = [];
  if (activity?.elapsedSeconds !== undefined) {
    parts.push(t(activity.phase === 'tool' ? 'card.status.tool_running' : 'card.status.working', undefined, locale),
      t('card.status.activity_elapsed', { seconds: activity.elapsedSeconds }, locale));
    if (activity.progressAgeSeconds !== undefined) {
      parts.push(t('card.status.activity_progress_age', { seconds: activity.progressAgeSeconds }, locale));
    }
  }
  if (queue?.status === 'known' && queue.pendingCount > 0) parts.push(t('card.status.queued_messages', { count: queue.pendingCount }, locale));
  return parts.join(' · ') || undefined;
}

/** Called with the live worker's turn-scoped projection. Trae retains its native phase display. */
export function streamCardExecutionLabel(
  cliId: string | undefined,
  observed: ExecutionActivity | undefined,
  modelQueueNotify = false,
): ActivityCardLabel | undefined {
  if (!cliId || isRemoteCliId(cliId) || observed?.elapsedSeconds === undefined) return undefined;
  return {
    ...(cliId !== 'traex' ? { workerAlive: true as const } : {}),
    activity: observed.phase === 'unknown' || (observed.phase === 'model_queue' && !modelQueueNotify)
      ? 'working' : observed.phase,
    elapsedSeconds: observed.elapsedSeconds,
    ...(observed.progressAgeSeconds !== undefined ? { progressAgeSeconds: observed.progressAgeSeconds } : {}),
  };
}
