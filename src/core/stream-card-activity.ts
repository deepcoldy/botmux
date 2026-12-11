import type { ActivityCardLabel } from '../im/lark/card-builder.js';
import type { ExecutionActivity } from './execution-activity.js';
import { isRemoteCliId } from './remote-cli-ids.js';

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
