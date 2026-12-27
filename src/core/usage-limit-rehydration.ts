import type { DaemonSession } from './types.js';

export type UsageLimitRehydrationContext =
  | 'adopt-restore'
  | 'restore'
  | 'remote-takeover'
  | 'resume';

export interface UsageLimitRehydrationDeps {
  context: UsageLimitRehydrationContext;
  restoreUsageLimitRuntimeState: (ds: DaemonSession) => void;
  scheduleUsageLimitPersistenceRetry: (ds: DaemonSession) => void;
  onDeferredPersist?: (
    context: UsageLimitRehydrationContext,
    sessionId: string,
    error: unknown,
  ) => void;
}

export type ArmUsageLimitResult = 'skipped' | 'armed' | 'deferred_persist';

/**
 * Rehydrate usage-limit runtime state and arm its retry timer ONLY after
 * active-session registration (and any synchronous worker/remote admission)
 * has succeeded.
 *
 * When an already-due usage limit throws on immediate persistence, catch the
 * transient error and degrade to fenced background retry under the registered
 * owner instead of aborting session restore, takeover, or resume.
 */
export function armUsageLimitAfterRegistration(
  ds: DaemonSession,
  deps: UsageLimitRehydrationDeps,
): ArmUsageLimitResult {
  if (!ds.usageLimit) return 'skipped';
  try {
    deps.restoreUsageLimitRuntimeState(ds);
    return 'armed';
  } catch (error) {
    deps.scheduleUsageLimitPersistenceRetry(ds);
    deps.onDeferredPersist?.(deps.context, ds.session.sessionId, error);
    return 'deferred_persist';
  }
}

/**
 * Cancel any armed usage-limit retry timer on a DaemonSession and clear its
 * handle so rejected or rolled-back session objects cannot leak timers.
 */
export function disarmUsageLimitRetryTimer(
  ds: Pick<DaemonSession, 'usageLimitRetryTimer'>,
): boolean {
  if (ds.usageLimitRetryTimer === undefined) return false;
  clearTimeout(ds.usageLimitRetryTimer);
  ds.usageLimitRetryTimer = undefined;
  return true;
}
