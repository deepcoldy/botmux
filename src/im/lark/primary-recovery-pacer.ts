import { extractLarkBusinessCode, LARK_CODE_FREQUENCY_LIMITED } from './lark-errors.js';
import { larkRetryAfterMs } from './api-gate.js';

/**
 * Request pacing for durable primary ingress recovery.
 *
 * Recovery reads the history of candidate chats after failover. Giving history
 * reads a dedicated token bucket (kept apart from api-gate's write bucket so
 * recovery can never delay replies or trip the write circuit breaker) and a
 * shared pause after a frequency-control answer lets all recovery workers back
 * off together instead of failing and restarting the whole pass.
 */
export interface PrimaryRecoveryPacerOptions {
  /** Sustained requests per second. */
  rps: number;
  /** Requests allowed back to back before pacing starts. */
  burst: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('durable primary ingress recovery aborted');
}

export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class PrimaryRecoveryPacer {
  private tokens: number;
  private refilledAt: number;
  private pausedUntil = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly options: PrimaryRecoveryPacerOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleepWithSignal;
    this.tokens = options.burst;
    this.refilledAt = this.now();
  }

  private refill(at: number): void {
    const elapsed = Math.max(0, at - this.refilledAt);
    this.tokens = Math.min(this.options.burst, this.tokens + elapsed * this.options.rps / 1000);
    this.refilledAt = at;
  }

  /** Wait for a request slot: past any shared pause, then one token. */
  async acquire(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const at = this.now();
      if (at < this.pausedUntil) {
        await this.sleep(this.pausedUntil - at, signal);
        continue;
      }
      this.refill(at);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil((1 - this.tokens) * 1000 / this.options.rps), signal);
    }
  }

  /** Hold every caller for `ms`. The bucket restarts empty when the pause ends,
   * so the quota that just said "slow down" gets the rate, not a fresh burst. */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    this.tokens = 0;
    this.refilledAt = this.pausedUntil;
  }
}

/** Feishu frequency control: business code 99991400 (legacy HTTP 400) or HTTP 429. */
export function isLarkFrequencyLimited(err: unknown): boolean {
  if (extractLarkBusinessCode(err) === LARK_CODE_FREQUENCY_LIMITED) return true;
  const e = err as { response?: { status?: number }; status?: number } | null | undefined;
  return (e?.response?.status ?? e?.status) === 429;
}

/** Backoff after the `attempt`-th consecutive frequency-control answer (0-based):
 * doubling from 1 s, at least the gateway's reset hint, at most 30 s. */
export function frequencyLimitBackoffMs(attempt: number, err: unknown): number {
  const doubling = Math.min(1_000 * 2 ** attempt, 30_000);
  return Math.min(Math.max(doubling, larkRetryAfterMs(err) ?? 0), 30_000);
}
