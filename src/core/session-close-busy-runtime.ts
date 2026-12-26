import type { DaemonSession } from './types.js';
import { hasQueuedCardCommand } from './card-command-queue-state.js';
import {
  hasPendingOrdinaryImInput,
  hasUnsettledAcceptedInput,
  rawInputSettled,
  sessionHasLiveWorkAfterTerminal,
} from './worker-pool.js';
import { sessionCloseBusyState, type SessionCloseBusyState } from './session-close-busy.js';
import type { BoundedBotTurnMutationResult } from './bot-turn-mutation-gate.js';

/** Collect the live evidence owned by worker-pool and the card-command queue,
 *  then apply the shared pure predicate. Call while holding the bot-turn
 *  mutation gate so admissions cannot cross the subsequent close effect. */
export function sessionCloseBusyNow(ds: DaemonSession): SessionCloseBusyState | undefined {
  return sessionCloseBusyState(ds, {
    pendingOrdinaryInput: hasPendingOrdinaryImInput(ds),
    unsettledAcceptedInput: hasUnsettledAcceptedInput(ds),
    rawInputUnsettled: !rawInputSettled(ds),
    postTerminalLiveWork: sessionHasLiveWorkAfterTerminal(ds),
    queuedCardCommand: hasQueuedCardCommand(ds),
  });
}

/**
 * Run an unconfirmed durable close as ONE admission-atomic operation. The
 * effect callback includes BOTH the durable effect-fence write and the actual
 * close; releasing the lease between the final busy read and either effect
 * would let a newly admitted turn be killed without confirmation.
 *
 * A busy result means `effect` was not invoked. An unsuccessful lease
 * acquisition throws before any close effect and remains retryable by the
 * durable dispatcher.
 */
export async function guardCloseEffectWithBusyConfirmation(
  resolveCurrent: () => DaemonSession | undefined,
  effect: () => Promise<void>,
  withMutation: <T>(
    action: () => Promise<T> | T,
  ) => Promise<BoundedBotTurnMutationResult<T>>,
): Promise<SessionCloseBusyState | undefined> {
  const mutation = await withMutation(async () => {
    const current = resolveCurrent();
    const busy = current ? sessionCloseBusyNow(current) : undefined;
    if (busy) return busy;
    await effect();
    return undefined;
  });
  if (!mutation.acquired) {
    throw new Error('busy-close recheck could not acquire the turn-mutation gate');
  }
  return mutation.value;
}
