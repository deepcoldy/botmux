/**
 * Bounded fallback for the viewport busy-marker prompt-ready veto.
 *
 * `deferPromptReadyWhileBusy` / `scheduleBusyPatternIdleProbe` re-probe the
 * screen every few seconds with no upper bound. Under sustained host load a
 * stale busy glyph can linger in the probe region even after the CLI has
 * actually returned to its composer: the screen stops changing and the input
 * prompt is visible, but the busy pattern still matches, so prompt-ready is
 * withheld indefinitely and a queued turn is never re-driven.
 *
 * This gate is the safety bound. It releases readiness ONLY when every
 * condition below holds at once, so a CLI that is genuinely still working
 * (screen/transcript actively changing, or the structured session-state store
 * reporting busy) can never be misread as idle:
 *
 *  1. the CLI process is alive (unknown liveness does not block);
 *  2. the input composer / ready pattern is on screen (positive idle evidence,
 *     never a mere absence of the busy marker);
 *  3. the structured session-state store does NOT report active work — that
 *     signal is authoritative and is never overridden here;
 *  4. the CLI's own transcript does NOT leave the turn open. Claude Code draws
 *     its `❯` composer while working, and with `prefersReducedMotion` its
 *     spinner is static: a real turn waiting on the API (thinking, a slow
 *     first token, retry backoff) shows busy footer + composer on a frozen
 *     screen for well over `stableScreenMs`, exactly like a stale glyph;
 *  5. the defer episode has lasted at least `fallbackMs`;
 *  6. the screen revision has stayed unchanged for at least `stableScreenMs`,
 *     i.e. the screen is frozen rather than still streaming.
 *
 * A tick vetoed by 3 or 4 neither starts nor extends an episode: the bound
 * only measures time during which the screen glyph alone holds readiness back.
 *
 * The class is clock-agnostic: callers pass `now` and the observed screen
 * revision explicitly, so the timing logic is deterministic under a fake clock.
 */
export interface BusyReadyFallbackThresholds {
  /** Minimum wall-clock a busy-marker defer episode must last before the bound may release readiness. */
  fallbackMs: number;
  /** Minimum wall-clock the screen revision must remain unchanged before a lingering busy marker is treated as stale. */
  stableScreenMs: number;
}

export interface BusyProbeObservation {
  now: number;
  /** Monotonic backend screen revision (increments on every screen update). */
  screenRevision: number;
  /** True when the CLI input composer / ready pattern is rendered on the current screen. */
  readyPatternVisible: boolean;
  /** True while the structured session-state store reports active work. Never overridden by this gate. */
  sessionStateBusy: boolean;
  /** True while the CLI's transcript still leaves the current turn open. Never overridden by this gate. */
  transcriptTurnOpen: boolean;
  /** False only when the CLI process is known to be dead; undefined/true means alive-or-unknown. */
  cliAlive: boolean | undefined;
}

export class BusyReadyFallbackGate {
  private deferStartedAt: number | null = null;
  private lastRevision = -1;
  private lastRevisionChangeAt = 0;

  constructor(private readonly thresholds: () => BusyReadyFallbackThresholds) {}

  /** Record one still-deferred probe tick. Tracks the episode start and the last screen-revision change. */
  observe(o: BusyProbeObservation): void {
    if (vetoed(o)) return;
    if (this.deferStartedAt === null) {
      this.deferStartedAt = o.now;
      this.lastRevisionChangeAt = o.now;
    }
    if (o.screenRevision !== this.lastRevision) {
      this.lastRevision = o.screenRevision;
      this.lastRevisionChangeAt = o.now;
    }
  }

  /** Drop all episode state; the next observe() starts a fresh episode. */
  reset(): void {
    this.deferStartedAt = null;
    this.lastRevision = -1;
    this.lastRevisionChangeAt = 0;
  }

  /** True only when a busy marker is stale (composer visible, screen frozen, CLI alive) past the bounded window. */
  shouldForceReady(o: BusyProbeObservation): boolean {
    if (this.deferStartedAt === null) return false;
    // Structured busy, an open transcript turn and a dead/unknown-composer CLI are never force-released.
    if (vetoed(o) || o.cliAlive === false || !o.readyPatternVisible) return false;
    const { fallbackMs, stableScreenMs } = this.thresholds();
    if (o.now - this.deferStartedAt < fallbackMs) return false;
    // A screen that is still streaming (revision changed recently) means real work.
    if (o.now - this.lastRevisionChangeAt < stableScreenMs) return false;
    return true;
  }
}

function vetoed(o: BusyProbeObservation): boolean {
  return o.sessionStateBusy || o.transcriptTurnOpen;
}

export interface FrozenCliEscalationThresholds {
  cooldownMs: number;
  /**
   * Minimum wall-clock an accepted write must stay at the frozen revision
   * before escalation is allowed. A healthy but temporarily quiet turn (long
   * model/tool pause with a static TUI) can show zero PTY bytes for tens of
   * seconds; any screen revision resets the episode immediately, and this bound
   * keeps the escalation from firing inside that plausible quiet stretch.
   * 0 disables the extra bound (unit fixtures with compressed clocks).
   */
  writeQuietMs?: number;
}

/** A repeated fallback after an unanswered write disproves the stale-glyph hypothesis. */
export class FrozenCliEscalationTracker {
  private lastForcedRevision: number | null = null;
  private unconfirmedWritesAfterForce = 0;
  private lastEscalatedAt: number | null = null;
  private lastWriteAt: number | null = null;
  private lastForcedAt: number | null = null;

  constructor(private readonly thresholds: () => FrozenCliEscalationThresholds = () => ({ cooldownMs: 120_000 })) {}

  observeScreenRevision(screenRevision: number): void {
    if (this.lastForcedRevision !== null && screenRevision !== this.lastForcedRevision) this.reset();
  }

  recordForcedReady(screenRevision: number, now: number = Date.now()): void {
    this.lastForcedRevision = screenRevision;
    this.unconfirmedWritesAfterForce = 0;
    this.lastWriteAt = null;
    this.lastForcedAt = now;
  }

  recordInputWrite(screenRevision: number, now: number = Date.now()): void {
    this.observeScreenRevision(screenRevision);
    if (this.lastForcedRevision !== null && screenRevision === this.lastForcedRevision) {
      this.unconfirmedWritesAfterForce += 1;
      this.lastWriteAt = now;
    }
  }

  /** True while a first forced-ready episode is armed and awaiting the repeated cycle. */
  hasArmedEpisode(): boolean {
    return this.lastForcedRevision !== null;
  }

  /**
   * Decide the repeated-force escalation at one fallback tick.
   *  - `escalate`: evidence is ripe and the cooldown allows; the episode is
   *    consumed (cooldown armed).
   *  - `wait`: the same frozen revision still has an unanswered write, but the
   *    post-write quiet bound has not elapsed or a structured turn is active.
   *    The caller keeps the probe chain alive and must NOT release prompt-ready
   *    or re-arm the episode.
   *  - `none`: escalation conditions are not met (no armed episode, revision
   *    moved, no write, or cooldown active); the caller takes the normal
   *    second-fallback path.
   */
  escalationDecision(screenRevision: number, now: number, activity: {
    activeTurn?: boolean;
    activityAtMs?: number;
  } = {}): 'escalate' | 'wait' | 'none' {
    this.observeScreenRevision(screenRevision);
    const episodeStartedAt = this.lastWriteAt ?? this.lastForcedAt;
    if (episodeStartedAt !== null && (activity.activityAtMs ?? 0) > episodeStartedAt) {
      // Any structured transcript/bridge activity after the first release or
      // accepted write proves the CLI advanced. It is not a frozen process.
      this.reset();
      return 'none';
    }
    if (this.lastForcedRevision === null || screenRevision !== this.lastForcedRevision
      || this.unconfirmedWritesAfterForce < 1) return 'none';
    if (activity.activeTurn) return 'wait';
    if (this.lastEscalatedAt !== null && now - this.lastEscalatedAt < this.thresholds().cooldownMs) return 'none';
    const writeQuietMs = this.thresholds().writeQuietMs ?? 0;
    if (writeQuietMs > 0 && this.lastWriteAt !== null && now - this.lastWriteAt < writeQuietMs) return 'wait';
    this.lastEscalatedAt = now;
    this.reset();
    return 'escalate';
  }

  /** Back-compat boolean wrapper for callers/tests that only need the fire decision. */
  shouldEscalateOnRepeatedForce(screenRevision: number, now: number): boolean {
    return this.escalationDecision(screenRevision, now) === 'escalate';
  }

  /** A screen recovery clears the episode, but only a new CLI lifetime clears the cooldown. */
  reset(clearCooldown = false): void {
    this.lastForcedRevision = null;
    this.unconfirmedWritesAfterForce = 0;
    this.lastWriteAt = null;
    this.lastForcedAt = null;
    if (clearCooldown) this.lastEscalatedAt = null;
  }
}
