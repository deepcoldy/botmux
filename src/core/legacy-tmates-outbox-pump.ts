import type { LegacyTMatesRetirementStartupNotice } from './legacy-tmates.js';

export interface LegacyTMatesOutboxPumpDeps {
  deliver(notice: LegacyTMatesRetirementStartupNotice): Promise<'delivered' | 'pending'>;
  /** Read the durable marker after every attempt: only a real ack may stop retries. */
  isPending(sessionId: string): boolean;
  schedule(delayMs: number, run: () => void): unknown;
  cancel?(timer: unknown): void;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Process-local single-flight pump for legacy retirement notifications. Durable
 * markers remain authoritative across restore; this class only de-duplicates
 * concurrent attempts and backs off transient failures without waiting for a
 * daemon restart. Every attempt rechecks the marker, so a newer close/ack can
 * retire work while an older attempt is in flight.
 */
export class LegacyTMatesOutboxPump {
  private readonly notices = new Map<string, LegacyTMatesRetirementStartupNotice>();
  private readonly inflight = new Map<string, Promise<'delivered' | 'pending'>>();
  private readonly timers = new Map<string, unknown>();
  private readonly attempts = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: LegacyTMatesOutboxPumpDeps) {}

  /** Deliver now when no attempt is already scheduled/inflight. */
  request(notice: LegacyTMatesRetirementStartupNotice): Promise<'delivered' | 'pending'> {
    this.notices.set(notice.sessionId, notice);
    const existing = this.inflight.get(notice.sessionId);
    if (existing) return existing;
    if (this.stopped) return Promise.resolve('pending');
    if (!this.deps.isPending(notice.sessionId)) {
      this.retire(notice.sessionId);
      return Promise.resolve('delivered');
    }
    if (this.timers.has(notice.sessionId)) return Promise.resolve('pending');
    const work = this.attempt(notice.sessionId);
    this.inflight.set(notice.sessionId, work);
    return work;
  }

  /** Schedule a retry after a caller's immediate delivery returned pending. */
  schedule(notice: LegacyTMatesRetirementStartupNotice): 'delivered' | 'pending' {
    this.notices.set(notice.sessionId, notice);
    if (this.stopped) return 'pending';
    if (!this.deps.isPending(notice.sessionId)) {
      this.retire(notice.sessionId);
      return 'delivered';
    }
    if (this.inflight.has(notice.sessionId) || this.timers.has(notice.sessionId)) return 'pending';
    this.arm(notice.sessionId);
    return 'pending';
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) this.deps.cancel?.(timer);
    this.timers.clear();
    this.notices.clear();
  }

  private async attempt(sessionId: string): Promise<'delivered' | 'pending'> {
    try {
      const notice = this.notices.get(sessionId);
      if (!notice || this.stopped) return 'pending';
      if (!this.deps.isPending(sessionId)) {
        this.retire(sessionId);
        return 'delivered';
      }
      await this.deps.deliver(notice).catch(() => 'pending');
      if (!this.deps.isPending(sessionId)) {
        this.retire(sessionId);
        return 'delivered';
      }
      this.arm(sessionId);
      return 'pending';
    } finally {
      this.inflight.delete(sessionId);
    }
  }

  private retire(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer !== undefined) {
      this.deps.cancel?.(timer);
      this.timers.delete(sessionId);
    }
    this.notices.delete(sessionId);
    this.attempts.delete(sessionId);
  }

  private arm(sessionId: string): void {
    if (this.stopped || this.timers.has(sessionId) || !this.deps.isPending(sessionId)) return;
    const attempt = (this.attempts.get(sessionId) ?? 0) + 1;
    this.attempts.set(sessionId, attempt);
    const base = this.deps.initialDelayMs ?? 1_000;
    const max = this.deps.maxDelayMs ?? 60_000;
    const delay = Math.min(max, base * attempt);
    const timer = this.deps.schedule(delay, () => {
      this.timers.delete(sessionId);
      if (this.stopped) return;
      const notice = this.notices.get(sessionId);
      if (!notice) return;
      const work = this.attempt(sessionId);
      this.inflight.set(sessionId, work);
    });
    this.timers.set(sessionId, timer);
  }
}
