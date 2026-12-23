import { logger } from '../utils/logger.js';

/** Dependency-free runtime view used by config stores and focused tests. */
export interface StreamingCardAutoTitleSession {
  larkAppId: string;
  cliAutoTitleControl?: { trigger(): void };
}

export type StreamingCardAutoTitleChangeHandler = (larkAppId: string, enabled: boolean) => void;

let currentHandler: StreamingCardAutoTitleChangeHandler | null = null;

/** Registered by the daemon, which owns the active-session registry. */
export function registerStreamingCardAutoTitleChangeHandler(
  handler: StreamingCardAutoTitleChangeHandler,
): () => void {
  currentHandler = handler;
  return () => {
    if (currentHandler === handler) currentHandler = null;
  };
}

/** Refresh every active session belonging to the changed bot. Both directions
 *  call trigger(): enabling starts an immediate read, while disabling cancels
 *  timers and invalidates an in-flight generation through the eligibility
 *  check. Repaint is unconditional so OFF also restores the legacy title.
 *  Duplicate registry aliases and one broken session cannot affect the others. */
export function broadcastStreamingCardAutoTitleChange<T extends StreamingCardAutoTitleSession>(
  sessions: Iterable<T>,
  larkAppId: string,
  repaint: (ds: T) => void,
): void {
  for (const ds of new Set(sessions)) {
    if (ds.larkAppId !== larkAppId) continue;
    try {
      ds.cliAutoTitleControl?.trigger();
    } catch (error) {
      logger.warn(`[streaming-card-auto-title] poller refresh failed app=${larkAppId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      repaint(ds);
    } catch (error) {
      logger.warn(`[streaming-card-auto-title] card refresh failed app=${larkAppId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Single post-write hook shared by Dashboard and /botconfig. */
export function notifyStreamingCardAutoTitleChanged(larkAppId: string, enabled: boolean): void {
  if (!currentHandler) return;
  try {
    currentHandler(larkAppId, enabled);
  } catch (error) {
    logger.warn(`[streaming-card-auto-title] change handler failed app=${larkAppId} enabled=${enabled}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
