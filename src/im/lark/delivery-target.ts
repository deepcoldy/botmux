import type { SessionReplyTarget } from '../../core/reply-target.js';

/** Short-lived, process-local evidence of the destination acknowledged by the
 * Lark provider. The daemon and CLI both create unified cards through this
 * client, so their publisher can persist the route that actually happened
 * rather than the pre-dispatch intent (which may be redirected by sessionReply).
 * Entries are consumed once by the unified-card publisher and bounded to avoid
 * retaining unrelated fleet traffic. */
const observed = new Map<string, SessionReplyTarget>();
const MAX_OBSERVED_DELIVERY_TARGETS = 512;

function key(larkAppId: string, messageId: string): string {
  return `${larkAppId}\0${messageId}`;
}

export function noteLarkDeliveryTarget(
  larkAppId: string, messageId: string, target: SessionReplyTarget,
): void {
  if (!larkAppId || !messageId) return;
  const id = key(larkAppId, messageId);
  observed.delete(id);
  observed.set(id, { ...target });
  while (observed.size > MAX_OBSERVED_DELIVERY_TARGETS) {
    const oldest = observed.keys().next().value;
    if (oldest === undefined) break;
    observed.delete(oldest);
  }
}

export function takeLarkDeliveryTarget(
  larkAppId: string, messageId: string,
): SessionReplyTarget | undefined {
  const id = key(larkAppId, messageId);
  const target = observed.get(id);
  if (!target) return undefined;
  observed.delete(id);
  return { ...target };
}
