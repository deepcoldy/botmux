import type { DaemonSession } from '../core/types.js';
import type { DaemonToWorker } from '../types.js';
import { resolveSessionReplyCardRecap, type ReplyCardRecapTransition } from './reply-card-recap-policy.js';
import { logger } from '../utils/logger.js';

/** Daemon-side notification that committed recap policy may revoke a session. */
export type AwaySummaryFocusRevocationHandler = (
  larkAppId: string,
  transition?: ReplyCardRecapTransition,
) => void;

let currentHandler: AwaySummaryFocusRevocationHandler | undefined;
let notifyingTransition: ReplyCardRecapTransition | undefined;

/** Register the live-session broadcast without linking config-store to worker-pool. */
export function registerAwaySummaryFocusRevocationHandler(
  handler: AwaySummaryFocusRevocationHandler,
): () => void {
  const previous = currentHandler;
  currentHandler = handler;
  return () => {
    if (currentHandler === handler) currentHandler = previous;
  };
}

/** Called after a committed policy change that can produce an ON→OFF session. */
export function notifyAwaySummaryFocusRevoked(larkAppId: string, transition?: ReplyCardRecapTransition): void {
  if (!currentHandler) return;
  const previousTransition = notifyingTransition;
  notifyingTransition = transition;
  try {
    currentHandler(larkAppId, transition);
  } catch (error) {
    logger.warn(`[away-summary] revocation broadcast failed for ${larkAppId}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    notifyingTransition = previousTransition;
  }
}

/** Cancel only sessions whose actual frozen launch transitions ON→OFF. The
 * optional absent transition preserves the legacy direct-notification helper. */
export function cancelAwaySummaryFocusForBot(
  sessions: Iterable<DaemonSession>,
  larkAppId: string,
  transition?: ReplyCardRecapTransition,
): number {
  let sent = 0;
  // Compatibility for existing one-argument handlers: cancellation performed
  // synchronously inside notify() inherits its transition even if the handler
  // does not forward the new second argument. Nested notifications restore the
  // outer transition in finally above.
  const effectiveTransition = transition ?? notifyingTransition;
  for (const ds of new Set(sessions)) {
    if (ds.larkAppId !== larkAppId) continue;
    const worker = ds.worker;
    if (!worker?.connected || worker.killed) continue;
    if (effectiveTransition) {
      const wasEnabled = resolveSessionReplyCardRecap(effectiveTransition.previous, ds.initConfig);
      const isEnabled = resolveSessionReplyCardRecap(effectiveTransition.next, ds.initConfig);
      if (!wasEnabled || isEnabled) continue;
    }
    try {
      worker.send({ type: 'away_summary_focus_cancel' } satisfies DaemonToWorker);
      sent += 1;
    } catch (error) {
      logger.warn(`[away-summary] ${ds.session.sessionId.slice(0, 8)}: revocation not sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return sent;
}
