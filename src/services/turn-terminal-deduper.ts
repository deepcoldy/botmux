function terminalKey(sessionId: string, turnId: string, dispatchAttempt?: number): string {
  return `${sessionId}:${turnId}:${dispatchAttempt ?? 'generic'}`;
}

/** Bounded worker-local gate. Observer loss may later be resolved by a real
 * native terminal; two contradictory confirmed terminals remain suppressed. */
export class TurnTerminalDeduper {
  /** Claimed terminal → the status it was claimed with. */
  private readonly emitted = new Map<string, string>();
  /** First constructed wire payload for a terminal whose direct IPC failed. */
  private readonly retryPayloads = new Map<string, { status: string; payload: unknown }>();

  constructor(private readonly maxEntries = 4_096) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('maxEntries must be a positive integer');
    }
  }

  /**
   * Claim one `(session, logical turn, dispatch attempt)` terminal. The first
   * confirmed caller wins. An ambiguous/unknown observation can be resolved by
   * a later native terminal without allowing contradictory confirmed results.
   */
  claim(sessionId: string, turnId: string, dispatchAttempt?: number, status = 'unknown'): boolean {
    if (!sessionId || !turnId) return false;
    const key = terminalKey(sessionId, turnId, dispatchAttempt);
    const previous = this.emitted.get(key);
    if (previous !== undefined && !(['ambiguous', 'unknown'].includes(previous) && ['completed', 'failed', 'cancelled'].includes(status))) return false;
    this.emitted.set(key, status);
    if (this.emitted.size > this.maxEntries) {
      const oldest = this.emitted.keys().next().value;
      if (oldest !== undefined) this.emitted.delete(oldest);
    }
    return true;
  }

  /** The status this terminal was claimed with, without claiming it;
   *  undefined while unclaimed. */
  statusOf(sessionId: string, turnId: string, dispatchAttempt?: number): string | undefined {
    if (!sessionId || !turnId) return undefined;
    return this.emitted.get(terminalKey(sessionId, turnId, dispatchAttempt));
  }

  /** Roll back a claim only when terminal IPC failed before acceptance.
   *  The status guard preserves a newer, contradictory claim if one raced us. */
  release(sessionId: string, turnId: string, dispatchAttempt: number | undefined, status: string): void {
    if (!sessionId || !turnId) return;
    const key = terminalKey(sessionId, turnId, dispatchAttempt);
    if (this.emitted.get(key) === status) this.emitted.delete(key);
  }

  /** Return only the same terminal status's first failed wire payload. A newer
   * contradictory status must construct its own payload instead of replaying
   * stale failure semantics. */
  retryPayload<T>(sessionId: string, turnId: string, dispatchAttempt: number | undefined, status: string): T | undefined {
    const entry = this.retryPayloads.get(terminalKey(sessionId, turnId, dispatchAttempt));
    return entry?.status === status ? entry.payload as T : undefined;
  }

  rememberRetryPayload(
    sessionId: string, turnId: string, dispatchAttempt: number | undefined,
    status: string, payload: unknown,
  ): void {
    const key = terminalKey(sessionId, turnId, dispatchAttempt);
    this.retryPayloads.delete(key);
    this.retryPayloads.set(key, { status, payload });
    while (this.retryPayloads.size > this.maxEntries) {
      const oldest = this.retryPayloads.keys().next().value;
      if (oldest === undefined) break;
      this.retryPayloads.delete(oldest);
    }
  }

  clearRetryPayload(sessionId: string, turnId: string, dispatchAttempt: number | undefined): void {
    this.retryPayloads.delete(terminalKey(sessionId, turnId, dispatchAttempt));
  }

  size(): number {
    return this.emitted.size;
  }
}
