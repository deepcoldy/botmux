/**
 * Marginal-admission rescue orchestration: when a worker fork is rejected in
 * the marginal memory band (available memory below reserve by ≤ MARGIN),
 * reclaim idle workers, wait briefly for the kernel to return their pages, and
 * re-check admission exactly once.
 *
 * This module owns only the injectable orchestration (reclaim → sleep →
 * recheck). It deliberately imports neither worker-pool nor the sweeper at
 * runtime — the reclaim action is injected by the caller — so the whole flow is
 * unit-testable with fake clocks and fakes, and no import cycle is introduced.
 */
import { scaleMs } from '../utils/timing.js';
import type { WorkerAdmissionDecision } from './worker-budget.js';
import type { IdleWorkerSweepResult } from './idle-worker-sweeper.js';

/** Wall-clock wait between reclaiming idle workers and the single re-check. */
export const MARGINAL_ADMISSION_RETRY_DELAY_MS = 2_000;

/**
 * Default wait: BOTMUX_TIME_SCALE aware (like utils/timing.delay) but unref'd
 * so a rescue in flight never holds daemon shutdown hostage for up to 2s; the
 * registry generation guard makes acting after shutdown a no-op anyway.
 */
const unrefDelay = (ms: number): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, scaleMs(ms));
  timer.unref?.();
});

export type MarginalAdmissionRetryOutcome =
  | { result: 'allowed'; decision: WorkerAdmissionDecision; reclaimed: number }
  | { result: 'still_blocked'; decision: WorkerAdmissionDecision; reclaimed: number };

interface MarginalAdmissionReclaimScope {
  /** Live view. New waiters can join while the mutation gate or a victim yields. */
  excludedSessionIds: ReadonlySet<string>;
  hasCurrentWaiter: () => boolean;
}

interface MarginalAdmissionWaiter {
  sessionId: string;
  isCurrent: () => boolean;
}

export interface MarginalAdmissionRetryDeps {
  /** Re-read host/cgroup pressure and re-evaluate admission after the wait. */
  readAdmission: () => WorkerAdmissionDecision;
  /** Suspend eligible idle workers (already gated by the caller). */
  reclaim: (scope: MarginalAdmissionReclaimScope) => Promise<IdleWorkerSweepResult[]> | IdleWorkerSweepResult[];
  /** Injectable sleep for tests; production uses the unref'd, BOTMUX_TIME_SCALE-aware wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to {@link MARGINAL_ADMISSION_RETRY_DELAY_MS}. */
  delayMs?: number;
}

interface MarginalAdmissionEpisode {
  addWaiter: (waiter: MarginalAdmissionWaiter) => void;
  finished: Promise<number>;
}

/**
 * One reclaim and page-return wait per bot under a concurrent marginal burst.
 * Only that resource recovery is shared. Each waiter checks admission anew and
 * retains responsibility for its own input and runtime lifetime.
 */
export class MarginalAdmissionRescue {
  private readonly pending = new Map<string, MarginalAdmissionEpisode>();

  retry(
    appId: string,
    waiter: MarginalAdmissionWaiter,
    deps: MarginalAdmissionRetryDeps,
  ): Promise<MarginalAdmissionRetryOutcome> {
    const episode = this.pending.get(appId) ?? this.startEpisode(appId, deps);
    episode.addWaiter(waiter);
    return episode.finished.then(reclaimed => {
      const decision = deps.readAdmission();
      return decision.allowed
        ? { result: 'allowed', decision, reclaimed }
        : { result: 'still_blocked', decision, reclaimed };
    });
  }

  private startEpisode(appId: string, deps: MarginalAdmissionRetryDeps): MarginalAdmissionEpisode {
    const excludedSessionIds = new Set<string>();
    const waiters: MarginalAdmissionWaiter[] = [];
    let open = true;
    const hasCurrentWaiter = () => open && waiters.some(waiter => waiter.isCurrent());
    const episode: MarginalAdmissionEpisode = {
      addWaiter(waiter) {
        excludedSessionIds.add(waiter.sessionId);
        waiters.push(waiter);
      },
      // Register this episode and its first waiter before starting a pass.
      finished: Promise.resolve().then(async () => {
        const suspended = hasCurrentWaiter() ? await deps.reclaim({ excludedSessionIds, hasCurrentWaiter }) : [];
        await (deps.sleep ?? unrefDelay)(deps.delayMs ?? MARGINAL_ADMISSION_RETRY_DELAY_MS);
        return suspended.length;
      }).finally(() => {
        open = false;
        if (this.pending.get(appId) === episode) this.pending.delete(appId);
      }),
    };
    this.pending.set(appId, episode);
    return episode;
  }
}
