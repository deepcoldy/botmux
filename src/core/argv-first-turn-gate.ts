/**
 * Deterministic gate for the argv-baked FIRST prompt's false idle.
 *
 * Background: adapters that bake the opening prompt into launch argv
 * (`passesInitialPromptViaArgs`) have no reliable "turn started" marker. Their
 * TUI paints an input box and goes quiet during cold start (plugin/model
 * loading) BEFORE the CLI consumes `--prompt`; quiescence then produces a
 * first idle that means "not started yet", not "turn complete". Accepting it
 * releases the turn authority and seeds a premature working→idle card flip.
 *
 * The gate decides whether a first idle edge must be HELD (and the idle
 * detector re-armed) until deterministic start evidence exists. This module is
 * pure so the exact timing counterexample (missed store confirmation at
 * ~2.4s → false idle at ~6s → false submit warning at ~44s) is unit-testable
 * without spawning a worker.
 *
 * Evidence tiers, in priority order:
 *  1. `busyArm` — Grok-class reliable-turn-terminal arm owns the first ready
 *     itself; the gate must not interfere.
 *  2. `evidenceSeen` — the start latch already fired (store row / transcript
 *     user event); release.
 *  3. `durableSubmission` — a CLI-owned durable store can prove `--prompt`
 *     ingestion (OpenCode/MiMoCode SQLite user row). `recorded` releases and
 *     latches; `absent`/`unreadable` hold until the bounded fail-open. The
 *     bound is *progress-aware*: while the CLI keeps emitting PTY output
 *     (spinner / plugin install / redraws) the quiet-stall deadline slides,
 *     so a multi-minute cold start is never mistaken for a stall; a genuinely
 *     silent CLI past the bound fails open to the historical quiescence
 *     behavior instead of parking the card forever.
 *  4. `hiddenSubmission` — hidden schedule runs with a store probe: fixed
 *     spawn-relative grace (the fail-open timer additionally reports an
 *     undelivered run).
 *  5. `piStructuredBridge` — Pi's always-on transcript + busy marker channel:
 *     fixed spawn-relative grace.
 *  6. Otherwise the adapter keeps its historical first-idle behavior.
 */

export type ArgvSubmissionProbeState = 'recorded' | 'absent' | 'unreadable';

export interface ArgvFirstTurnGateInput {
  /** shouldTrackArgvBakedFirstPrompt: argv prompt exists and was not queued. */
  needsWorkingSeed: boolean;
  /** Grok-class reliable terminal busy arm is pending. */
  busyArm: boolean;
  /** Start evidence latch already set for this spawn. */
  evidenceSeen: boolean;
  nowMs: number;
  /** Fixed spawn-relative grace deadline (Pi / hidden path). */
  graceDeadlineMs: number;
  /** Pi-style structured transcript bridge with start evidence. */
  piStructuredBridge: boolean;
  /** Store-backed durable argv probe for this spawn (OpenCode/MiMoCode). */
  durableSubmission?: { state: ArgvSubmissionProbeState } | null;
  /** Hidden schedule-run store probe (existing evidence slot). */
  hiddenSubmission?: { state: ArgvSubmissionProbeState } | null;
  /** Milliseconds since the last PTY output chunk (0 when none yet). */
  quietMs?: number;
  /**
   * Quiet-stall bound for the durable branch after the fixed grace. While the
   * PTY produced output within this window the deadline slides; once the CLI
   * has been silent for this long with no store row, fail open.
   */
  durableQuietFailOpenMs?: number;
}

export type ArgvFirstTurnGateDecision =
  | { hold: true }
  | { hold: false; /** Caller may latch start evidence when the store recorded. */ latchEvidence: boolean };

export function decideArgvFirstTurnGate(input: ArgvFirstTurnGateInput): ArgvFirstTurnGateDecision {
  if (!input.needsWorkingSeed || input.busyArm || input.evidenceSeen) {
    return { hold: false, latchEvidence: false };
  }

  if (input.durableSubmission) {
    if (input.durableSubmission.state === 'recorded') {
      return { hold: false, latchEvidence: true };
    }
    // A fixed initial grace covers ordinary fast cold starts. Afterwards,
    // live PTY progress keeps the hold alive (sliding quiet-stall bound);
    // only a CLI that has gone fully quiet for the bound fails open.
    const withinFixedGrace = input.nowMs < input.graceDeadlineMs;
    const quietMs = input.quietMs ?? Number.POSITIVE_INFINITY;
    const progressFresh = typeof input.durableQuietFailOpenMs === 'number'
      && input.durableQuietFailOpenMs > 0
      && quietMs < input.durableQuietFailOpenMs;
    if (withinFixedGrace || progressFresh) return { hold: true };
    return { hold: false, latchEvidence: false };
  }

  if (input.hiddenSubmission) {
    if (input.hiddenSubmission.state === 'recorded') {
      return { hold: false, latchEvidence: true };
    }
    return input.nowMs < input.graceDeadlineMs ? { hold: true } : { hold: false, latchEvidence: false };
  }

  if (!input.piStructuredBridge) return { hold: false, latchEvidence: false };
  return input.nowMs < input.graceDeadlineMs ? { hold: true } : { hold: false, latchEvidence: false };
}

/**
 * Effective fail-open deadline for the spawn-argv turn-start watchdog.
 *
 * For durable store-backed prompts the deadline slides with the last PTY
 * progress: the watchdog must not fire (and therefore force an idle) while a
 * slow cold start is still painting/installing. The returned deadline is at
 * least the fixed grace deadline. Pure so the sliding arithmetic is testable.
 */
export function effectiveArgvStartDeadlineMs(input: {
  fixedDeadlineMs: number;
  lastPtyOutputAtMs: number;
  nowMs: number;
  quietFailOpenMs: number;
  durableStoreBacked: boolean;
}): number {
  if (!input.durableStoreBacked || !Number.isFinite(input.lastPtyOutputAtMs) || input.lastPtyOutputAtMs <= 0) {
    return input.fixedDeadlineMs;
  }
  const quietDeadline = input.lastPtyOutputAtMs + input.quietFailOpenMs;
  // Only slide forward while the CLI is still within the quiet window; once
  // the quiet bound has elapsed the fixed deadline already governs fail-open.
  if (input.nowMs - input.lastPtyOutputAtMs >= input.quietFailOpenMs) return input.fixedDeadlineMs;
  return Math.max(input.fixedDeadlineMs, quietDeadline);
}
