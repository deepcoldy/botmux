/**
 * Opt-in per-turn inactivity watchdog for CLIs without a native turn timeout.
 *
 * Unlike a total execution budget, this measures QUIET time. Every real tool /
 * transcript / terminal output observation calls `noteActivity`, so a long task
 * that keeps producing tool events never reaches either threshold. PTY repaint
 * heartbeats may also be fed by the worker; they are intentionally conservative
 * (they can postpone convergence, but cannot kill a live task).
 *
 * Pure and clock-injectable: no timers, fs or IPC. The worker owns the polling
 * interval and decides how to interrupt/publish; tests drive `poll()` directly.
 */

/** Same arm-able bound as turnTimeoutMs: Node setTimeout is a signed 32-bit int. */
export const MAX_TURN_INACTIVITY_TIMEOUT_MS = 2_147_483_647;

export type TurnInactivityStage = 'submitting' | 'model' | 'tool' | 'terminal' | 'unknown';

export interface TurnInactivityTimeoutEvent {
  action: 'soft_warning' | 'hard_timeout';
  turnId: string;
  dispatchAttempt?: number;
  /** Ms since the last observed activity at evaluation time. */
  idleMs: number;
  hardTimeoutMs: number;
  lastStage: TurnInactivityStage;
  /** A clock jump can skip the soft threshold; the worker should send both. */
  softWarningDue?: boolean;
}

interface Episode {
  turnId: string;
  dispatchAttempt?: number;
  startedAtMs: number;
  lastActivityAtMs: number;
  lastStage: TurnInactivityStage;
  warned: boolean;
  /** True once the episode observed evidence that the turn actually left the
   *  idle prompt: an exact-turn literal write, real activity, or a ready→busy
   *  transition after arm. Without this, a stale prompt-ready latch from BEFORE
   *  arming could settle the episode on its first tick and silently disable it. */
  seenBusy: boolean;
  /** Last readiness level observed by this episode. An episode armed while its
   *  predecessor is busy must not count that pre-existing busy level as its own. */
  lastPromptReady?: boolean;
  /** PTY output has no exact-turn attribution. It may establish busy only when
   *  the episode was armed at an idle prompt, never while a predecessor was busy. */
  readonly ptyCanProveBusy: boolean;
}

function episodeKey(turnId: string, dispatchAttempt?: number): string {
  return `${turnId}\u0000${dispatchAttempt ?? ''}`;
}

/** Normalize untrusted bots.json / dashboard input. Invalid values disable the
 * watchdog, matching turnTimeoutMs's lenient registry behavior. The setup and
 * dashboard write paths validate separately and reject an explicit bad value. */
export function normalizeTurnInactivityTimeoutMs(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value > 0
    && value <= MAX_TURN_INACTIVITY_TIMEOUT_MS
    ? value
    : undefined;
}

/** Soft warning at half the hard threshold; tiny test/config values remain usable. */
export function softTurnInactivityTimeoutMs(hardTimeoutMs: number): number {
  return Math.max(1, Math.floor(hardTimeoutMs / 2));
}

export class TurnInactivityWatchdog {
  private readonly episodes = new Map<string, Episode>();
  private readonly hardTimeoutMs: number;
  private readonly softTimeoutMs: number;

  constructor(hardTimeoutMs: number | undefined, opts: { softTimeoutMs?: number; maxEpisodes?: number } = {}) {
    this.hardTimeoutMs = normalizeTurnInactivityTimeoutMs(hardTimeoutMs) ?? 0;
    this.softTimeoutMs = opts.softTimeoutMs !== undefined
      ? Math.max(1, Math.floor(opts.softTimeoutMs))
      : softTurnInactivityTimeoutMs(this.hardTimeoutMs || 1);
    this.maxEpisodes = Math.max(1, opts.maxEpisodes ?? 64);
  }

  private readonly maxEpisodes: number;

  get enabled(): boolean {
    return this.hardTimeoutMs > 0;
  }

  start(
    turnId: string | undefined,
    dispatchAttempt?: number,
    nowMs: number = Date.now(),
    stage: TurnInactivityStage = 'submitting',
    promptReadyAtArm?: boolean,
    ownWriteBusy = false,
  ): void {
    if (!turnId || !this.enabled) return;
    const key = episodeKey(turnId, dispatchAttempt);
    this.episodes.delete(key);
    this.episodes.set(key, {
      turnId, dispatchAttempt,
      startedAtMs: nowMs,
      lastActivityAtMs: nowMs,
      lastStage: stage,
      warned: false,
      seenBusy: ownWriteBusy,
      lastPromptReady: promptReadyAtArm,
      ptyCanProveBusy: promptReadyAtArm !== false,
    });
    while (this.episodes.size > this.maxEpisodes) {
      const oldest = this.episodes.keys().next().value;
      if (oldest === undefined) break;
      this.episodes.delete(oldest);
    }
  }

  /** Record real progress for exactly one turn/attempt. Activity after a soft
   * warning re-arms the quiet window, so resumed work is never killed. */
  noteActivity(
    turnId: string | undefined,
    dispatchAttempt?: number,
    nowMs: number = Date.now(),
    stage?: TurnInactivityStage,
    proveBusy = true,
  ): void {
    if (!turnId || !this.enabled) return;
    const episode = this.episodes.get(episodeKey(turnId, dispatchAttempt));
    if (!episode) return;
    // A delayed event must not move the clock backwards.
    episode.lastActivityAtMs = Math.max(episode.lastActivityAtMs, nowMs);
    if (stage) episode.lastStage = stage;
    episode.warned = false;
    if (proveBusy) episode.seenBusy = true;
  }

  /** PTY output always resets the quiet clock, but it can prove a new episode
   *  busy only when no predecessor was busy at arm time. In particular, a
   *  predecessor frame cannot donate busy evidence to a type-ahead successor. */
  notePtyActivity(
    turnId: string | undefined,
    dispatchAttempt?: number,
    nowMs: number = Date.now(),
  ): void {
    const episode = turnId ? this.episodes.get(episodeKey(turnId, dispatchAttempt)) : undefined;
    if (!episode) return;
    this.noteActivity(turnId, dispatchAttempt, nowMs, 'terminal', episode.ptyCanProveBusy);
  }

  /** Observe the current readiness level and return whether it is safe to
   *  settle this exact episode. Only a ready→busy edge observed AFTER arm counts
   *  as busy evidence. In particular, an episode armed while its predecessor is
   *  busy ignores the predecessor's first ready edge, then waits for a fresh
   *  busy edge (or exact-turn activity) before accepting a later ready edge. */
  observePromptReady(turnId: string | undefined, dispatchAttempt: number | undefined, isPromptReady: boolean): boolean {
    if (!turnId || !this.enabled) return false;
    const episode = this.episodes.get(episodeKey(turnId, dispatchAttempt));
    if (!episode) return false;
    if (episode.lastPromptReady === true && !isPromptReady) episode.seenBusy = true;
    episode.lastPromptReady = isPromptReady;
    return isPromptReady && episode.seenBusy;
  }

  /** Terminal / cancel / CLI replacement: remove without emitting. */
  settle(turnId: string | undefined, dispatchAttempt?: number): void {
    if (!turnId) return;
    this.episodes.delete(episodeKey(turnId, dispatchAttempt));
  }

  clear(): void {
    this.episodes.clear();
  }

  size(): number {
    return this.episodes.size;
  }

  snapshot(turnId: string, dispatchAttempt?: number): Readonly<Episode> | undefined {
    return this.episodes.get(episodeKey(turnId, dispatchAttempt));
  }

  /** Evaluate every active episode. A hard-timeout episode is consumed; a
   * soft-warning episode stays so the next poll can reach the hard threshold. */
  poll(nowMs: number = Date.now()): TurnInactivityTimeoutEvent[] {
    if (!this.enabled) return [];
    const events: TurnInactivityTimeoutEvent[] = [];
    for (const [key, episode] of this.episodes) {
      const idleMs = Math.max(0, nowMs - episode.lastActivityAtMs);
      const base = {
        turnId: episode.turnId,
        ...(episode.dispatchAttempt !== undefined ? { dispatchAttempt: episode.dispatchAttempt } : {}),
        idleMs,
        hardTimeoutMs: this.hardTimeoutMs,
        lastStage: episode.lastStage,
      };
      if (idleMs >= this.hardTimeoutMs) {
        events.push({ ...base, action: 'hard_timeout', ...(episode.warned ? {} : { softWarningDue: true }) });
        this.episodes.delete(key);
      } else if (!episode.warned && idleMs >= this.softTimeoutMs) {
        episode.warned = true;
        events.push({ ...base, action: 'soft_warning' });
      }
    }
    return events;
  }
}
