/** A missing handle is not proof that its persistent CLI has exited. Keep the
 * queue owned by the worker and give the existing lifecycle machinery one
 * bounded recovery attempt, rather than silently accepting inputs forever. */
export interface MissingBackendSnapshot {
  generation: number;
  restartEpoch: number;
  backendPresent: boolean;
  inputPending: boolean;
  initializing: boolean;
  restarting: boolean;
  retiring: boolean;
}

export type MissingBackendRecoveryResult = 'recovered' | 'retry' | 'unavailable' | 'superseded';

export interface MissingBackendRecoveryDeps {
  snapshot(): MissingBackendSnapshot;
  /** The epoch witness is called by each internally-owned follow-up restart.
   * External successors never call it, so the original episode still retires. */
  recover(generation: number, witnessRestartEpoch: (restartEpoch: number) => void): Promise<MissingBackendRecoveryResult>;
  unavailable(): void;
}

interface RecoveryEpisode {
  generation: number;
  restartEpoch: number;
  startedAt: number;
  notified: boolean;
  recovering: boolean;
}

export class MissingBackendRecovery {
  private episode: RecoveryEpisode | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly deps: MissingBackendRecoveryDeps,
    private readonly timings: { graceMs?: number; retryMs?: number; timeoutMs?: number } = {},
  ) {}

  request(): void {
    if (this.disposed) return;
    const state = this.deps.snapshot();
    if (state.backendPresent || !state.inputPending || state.retiring) {
      this.clear();
      return;
    }
    // A real initialization/restart has its own owner, timers and failure
    // handling. Never race it with a second recovery lineage.
    if (state.initializing || state.restarting) return;
    if (this.episode && this.episode.generation !== state.generation) this.clear();
    if (!this.episode) {
      this.episode = { generation: state.generation, restartEpoch: state.restartEpoch, startedAt: Date.now(), notified: false, recovering: false };
    }
    if (this.episode.notified || this.episode.recovering || this.timer) return;
    this.arm(this.timings.graceMs ?? 1_000, this.episode);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.deadline) clearTimeout(this.deadline);
    this.timer = undefined;
    this.deadline = undefined;
    this.episode = undefined;
  }

  private current(episode: RecoveryEpisode): boolean {
    if (this.disposed || this.episode !== episode) return false;
    const state = this.deps.snapshot();
    // Installing a backend object is not restart completion: spawn/teardown
    // can still await indefinitely with the input queue owned by this episode.
    // Only a settled recovery may use backend presence as its success witness.
    const ownedRestartInFlight = episode.recovering && state.restarting;
    if ((state.backendPresent && !ownedRestartInFlight) || !state.inputPending || state.retiring) {
      this.clear();
      return false;
    }
    if (!episode.recovering && (state.generation !== episode.generation
      || state.restartEpoch !== episode.restartEpoch)) {
      this.clear();
      return false;
    }
    if (episode.recovering && state.restartEpoch !== episode.restartEpoch) {
      this.clear();
      return false;
    }
    return true;
  }

  private notify(episode: RecoveryEpisode): void {
    if (!this.current(episode) || episode.notified) return;
    episode.notified = true;
    try { this.deps.unavailable(); } catch { /* notification must not lose the owned queue */ }
  }

  private arm(delay: number, episode: RecoveryEpisode): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick(episode);
    }, delay);
    this.timer.unref?.();
  }

  private async tick(episode: RecoveryEpisode): Promise<void> {
    if (!this.current(episode)) return;
    const state = this.deps.snapshot();
    if (state.initializing || state.restarting) {
      this.clear();
      return;
    }
    if (Date.now() - episode.startedAt >= (this.timings.timeoutMs ?? 120_000)) {
      this.notify(episode);
      return;
    }
    episode.recovering = true;
    const deadline = setTimeout(() => this.notify(episode),
      Math.max(0, (this.timings.timeoutMs ?? 120_000) - (Date.now() - episode.startedAt)));
    this.deadline = deadline;
    deadline.unref?.();
    let outcome: MissingBackendRecoveryResult;
    try {
      const recovery = this.deps.recover(episode.generation, restartEpoch => {
        // An owned replacement-exit / convergence follow-up advances the epoch
        // without creating a new recovery episode. A stale callback must never
        // retarget a newer episode after this one has retired.
        if (!this.disposed && this.episode === episode) episode.restartEpoch = restartEpoch;
      });
      // The recovery synchronously enters its own restart before returning
      // the promise. Keep that operation's witness: generation increments
      // during its spawn are normal, a later unwitnessed epoch is a successor.
      episode.restartEpoch = this.deps.snapshot().restartEpoch;
      outcome = await recovery;
    } catch {
      outcome = 'unavailable';
    } finally {
      clearTimeout(deadline);
      if (this.deadline === deadline) this.deadline = undefined;
    }
    if (!this.current(episode)) return;
    const current = this.deps.snapshot();
    // Even a successful spawn can immediately hand over to replacement-exit
    // or launch-config convergence. That successor owns the queued inputs;
    // do not misreport its normal restart window as a failed recovery.
    if (current.initializing || current.restarting) {
      this.clear();
      return;
    }
    if (outcome === 'retry' && !episode.notified) {
      episode.recovering = false;
      if (current.generation !== episode.generation) { this.clear(); return; }
      this.arm(this.timings.retryMs ?? 1_000, episode);
      return;
    }
    this.notify(episode);
    episode.recovering = false;
  }
}
