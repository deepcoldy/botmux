/**
 * Compaction status visibility — the daemon's per-session view of "a context
 * compaction is running, and did it ever finish?".
 *
 * A threshold auto-compact is started by writing `/compact` into the session
 * (see `observeAutoCompact` in ../daemon.js). The completion evidence arrives
 * much later and through a different channel: Claude's SessionStart hook
 * reports `source=compact` (see `handleSessionLifecycleSignal`). Between the
 * two the user sees nothing at all — the only hint was the previous turn's
 * card footer, which is a stale snapshot.
 *
 * This tracker owns that gap: it holds the pending record for one session, and
 * the daemon renders it as a status card that is patched from "compacting" to a
 * terminal phase. It is deliberately notification-only: nothing here gates a
 * turn, arms a fence or holds a slot.
 */

/** Lifecycle of one user-visible compaction status. */
export type CompactStatusPhase =
  /** The `/compact` was delivered; no completion signal yet. */
  | 'compacting'
  /** The SessionStart(compact) signal arrived. */
  | 'completed'
  /** No completion signal in time, or the worker/session went away. */
  | 'interrupted';

export interface CompactStatusEntry {
  readonly sessionId: string;
  /** The topic the status message belongs to (the session anchor). */
  readonly anchor: string;
  readonly larkAppId: string;
  /** The passthrough turn that carried the `/compact`, when there was one. */
  readonly turnId?: string;
  readonly startedAtMs: number;
  /** Absolute deadline after which the status is settled as interrupted. */
  readonly deadlineMs: number;
  phase: CompactStatusPhase;
  /** The Lark message id of the posted status card, once it is known. */
  messageId?: string;
}

/**
 * How long a compaction may stay "compacting" before the daemon gives up on
 * the completion signal. A real Claude compaction takes seconds; the bound is
 * generous because a loaded host can stall the hook for a long time, but it
 * must be finite — a status that never leaves "compacting" is worse than no
 * status at all.
 */
export const COMPACT_STATUS_TIMEOUT_MS = 5 * 60_000;

/**
 * One pending compaction status per session. `arm` replaces any previous
 * entry for the same session (a second compaction supersedes the first) and
 * returns the replaced entry so the caller can settle it.
 */
export class CompactStatusTracker {
  private readonly entries = new Map<string, CompactStatusEntry>();

  /**
   * Register a pending status. Returns the entry it replaced, if any.
   *
   * A superseded entry is moved to `interrupted` HERE, not by the caller: the
   * caller's card may not have been posted yet (its message id lands later),
   * and the late-arriving id only patches the card when the entry's phase is
   * no longer `compacting`. Leaving the evicted entry on `compacting` would
   * strand its card on "compacting" forever.
   */
  arm(entry: CompactStatusEntry): CompactStatusEntry | undefined {
    const previous = this.entries.get(entry.sessionId);
    if (previous) previous.phase = 'interrupted';
    this.entries.set(entry.sessionId, entry);
    return previous;
  }

  /**
   * Record the id of the posted status message. The card cannot be patched
   * before the send resolves, and a completion signal can land in between, so
   * the id is attached late and the patch is driven off the entry's phase.
   */
  attachMessage(sessionId: string, messageId: string): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry || !messageId) return false;
    entry.messageId = messageId;
    return true;
  }

  /**
   * Move a pending status to a terminal phase and drop it from the tracker.
   * The entry is returned (and mutated in place) so the caller can patch the
   * already-posted card.
   */
  settle(sessionId: string, phase: CompactStatusPhase): CompactStatusEntry | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    entry.phase = phase;
    this.entries.delete(sessionId);
    return entry;
  }

  /**
   * Settle every status whose deadline has passed as interrupted. Returns the
   * settled entries so the caller can patch their cards.
   */
  sweep(nowMs: number): CompactStatusEntry[] {
    const expired: CompactStatusEntry[] = [];
    for (const [sessionId, entry] of [...this.entries]) {
      if (entry.deadlineMs > nowMs) continue;
      entry.phase = 'interrupted';
      this.entries.delete(sessionId);
      expired.push(entry);
    }
    return expired;
  }

  /** Drop a pending status without settling it (session closed). */
  clear(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  peek(sessionId: string): CompactStatusEntry | undefined {
    return this.entries.get(sessionId);
  }

  get size(): number {
    return this.entries.size;
  }
}
