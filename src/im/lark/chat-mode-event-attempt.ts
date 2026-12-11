import { BoundedMap } from '../../utils/bounded-map.js';
import type { ChatModeEventAttempt } from './client.js';

interface Entry {
  readonly attempt: ChatModeEventAttempt;
  /** Object identity of the current Inbox claim, never a persisted value. */
  consumer?: object;
}

/**
 * Process-local chat-mode attempts for durable realtime events.
 *
 * The durable row carries only its eventId. An attempt is deliberately retained
 * after its Promise settles so the later consumer of the SAME event can use the
 * result; releasing that event and acquiring it again creates a new attempt.
 * A registry miss after restart/failover is normal and causes a fresh lookup.
 * The bound only drops the optional optimization, never the durable event.
 *
 * There is intentionally no duplicate/enqueue-error cleanup: SQLite may already
 * have claimed the row before canonical dispatch installs its consumer marker,
 * and an ACK/store error does not prove that no row exists. Bounded eviction is
 * the safe cleanup for an attempt that never finds a consumer.
 */
export class ChatModeEventAttemptRegistry {
  private readonly attempts: BoundedMap<string, Entry>;

  constructor(
    private readonly createAttempt: (larkAppId: string, chatId: string) => ChatModeEventAttempt,
    maxEntries = 1000,
  ) {
    this.attempts = new BoundedMap(maxEntries);
  }

  acquire(eventId: string, larkAppId: string, chatId: string): ChatModeEventAttempt {
    const existing = this.attempts.get(eventId);
    if (existing?.attempt.larkAppId === larkAppId && existing.attempt.chatId === chatId) {
      return existing.attempt;
    }
    // A reused eventId with different chat identity must never borrow the old
    // attempt. Its eventual release is fenced by object identity below.
    const attempt = this.createAttempt(larkAppId, chatId);
    this.attempts.set(eventId, { attempt });
    return attempt;
  }

  /** Adopt an unclaimed ingress attempt, or replace one still owned by an older
   * claim. A replacement claim must re-query even if the old handler is still
   * unwinding; object-identity release keeps the old finally from deleting it. */
  claim(eventId: string, larkAppId: string, chatId: string, consumer: object): ChatModeEventAttempt {
    const existing = this.attempts.get(eventId);
    if (existing?.attempt.larkAppId === larkAppId && existing.attempt.chatId === chatId
        && (existing.consumer === undefined || existing.consumer === consumer)) {
      existing.consumer = consumer;
      return existing.attempt;
    }
    const attempt = this.createAttempt(larkAppId, chatId);
    this.attempts.set(eventId, { attempt, consumer });
    return attempt;
  }

  /** Realtime ordering joins only an existing attempt; recovery has no realtime
   * warmer and therefore keeps its ordinary lookup path. */
  peek(eventId: string): ChatModeEventAttempt | undefined {
    return this.attempts.get(eventId)?.attempt;
  }

  release(eventId: string, attempt: ChatModeEventAttempt): void {
    if (this.attempts.get(eventId)?.attempt === attempt) this.attempts.delete(eventId);
  }
}
