import type { LegacyTMatesRetirementStartupNotice } from './legacy-tmates.js';
import { LegacyTMatesOutboxPump } from './legacy-tmates-outbox-pump.js';
import * as sessionStore from '../services/session-store.js';

/**
 * Delivery/acknowledgement semantics for the legacy TMates retirement outbox.
 * Dependency-injected so every IM surface shares the same rules without pulling
 * daemon or client code into the session-store / Dashboard module graphs.
 */
export async function deliverLegacyTMatesNoticeWithFallback(opts: {
  /** Ordinary topic/chat reply. An empty string means nothing was posted. */
  primary: () => Promise<string>;
  /** Optional owner-direct fallback used when the ordinary reply is suppressed/fails. */
  fallback?: () => Promise<string>;
  /** Remove only the pending notification marker, never the permanent residual. */
  acknowledge: () => void;
  /** Delivery and acknowledgement failures are logged by the caller, never rethrown. */
  onError: (error: unknown) => void;
}): Promise<'delivered' | 'pending'> {
  const attempt = async (send: (() => Promise<string>) | undefined): Promise<string> => {
    if (!send) return '';
    try { return (await send()).trim(); }
    catch (error) { opts.onError(error); return ''; }
  };

  let messageId = await attempt(opts.primary);
  if (!messageId) messageId = await attempt(opts.fallback);
  if (!messageId) return 'pending';
  try { opts.acknowledge(); }
  catch (error) { opts.onError(error); }
  return 'delivered';
}

let outboxPump: LegacyTMatesOutboxPump | undefined;

/** Register the daemon's real delivery once; tests may inject a deterministic one. */
export function registerLegacyTMatesOutboxDelivery(
  deliver: (notice: LegacyTMatesRetirementStartupNotice) => Promise<'delivered' | 'pending'>,
): void {
  outboxPump = new LegacyTMatesOutboxPump({
    deliver,
    isPending: sessionId => sessionStore.getOwnedSession(sessionId)?.legacyTMatesRetirementNotice?.noticePending === true,
    schedule: (delayMs, run) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return timer;
    },
    cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  });
}

/** Immediate startup delivery, shared with any in-flight/runtime retry. */
export function requestLegacyTMatesRetirementDelivery(
  notice: LegacyTMatesRetirementStartupNotice,
): Promise<'delivered' | 'pending'> {
  return outboxPump?.request(notice) ?? Promise.resolve('pending');
}

/** Arm a runtime retry after an explicit close/repo-switch returned pending. */
export function scheduleLegacyTMatesRetirementRetry(sessionId: string): void {
  if (!outboxPump) return;
  const session = sessionStore.getOwnedSession(sessionId);
  if (!session) return;
  sessionStore.migrateLegacyTMatesRetirementNotices();
  const marker = session.legacyTMatesRetirementNotice;
  // Always reconcile through the pump, even when the marker is already gone:
  // its retire branch cancels any older unref timer immediately.
  outboxPump.schedule({
    kind: 'legacy_tmates_retirement',
    sessionId,
    ...(session.larkAppId ? { larkAppId: session.larkAppId } : {}),
    ...(session.chatId ? { chatId: session.chatId } : {}),
    ...(session.rootMessageId ? { rootMessageId: session.rootMessageId } : {}),
    ...(session.ownerOpenId ? { ownerOpenId: session.ownerOpenId } : {}),
    ...(marker?.remoteTaskIds?.length ? { remoteTaskIds: [...marker.remoteTaskIds] } : {}),
  });
}
