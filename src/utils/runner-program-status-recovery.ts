/**
 * Bounded recovery for a botmux-managed framed runner (AtomCode) whose OSC 7501
 * `working` hold never receives its terminal `idle` frame.
 *
 * The runner emits `working` per turn and `idle` only after the trusted final
 * marker, display flush and prompt. Once the first report engages the
 * IdleDetector's program-status authority, screen silence no longer releases a
 * held `working` (the detector's `feed()` returns early in authority mode). If
 * the terminal idle frame is lost on the observer/transport path, the trusted
 * runner `final` plus a freshly rendered prompt are the deterministic evidence
 * that the turn ended. This module is the pure, testable decision core; the
 * worker owns the timer, screen capture and detector release.
 */

/**
 * Grace after the trusted final settles before recovery may release. The happy
 * path's idle frame is written in the same runner drain milliseconds after the
 * final marker; this bound matches the old screen-quiescence window and only
 * covers scheduling/render lag. A timer that fires late fires late, never early,
 * and the recovery no-ops once the real idle cleared the hold.
 */
export const RUNNER_PROGRAM_STATUS_RECOVERY_MS = 2_500;

/** Recheck cadence when the screen does not yet admit the release. */
export const RUNNER_PROGRAM_STATUS_RECOVERY_RECHECK_MS = 2_000;

/** Maximum lifetime of one recovery episode (one settled final) before the
 *  timer chain stops; a later final re-arms a fresh episode. */
export const RUNNER_PROGRAM_STATUS_RECOVERY_MAX_MS = 30_000;

export interface RunnerIdleRecoveryInput {
  /** IdleDetector still holds a `working` record (not `blocked`). */
  heldWorking: boolean;
  /** Milliseconds since the trusted runner final settled. */
  sinceFinalMs: number;
  /** ANSI-stripped current viewport text. */
  screenText: string;
  /** Adapter prompt anchor (AtomCode: `/^›\r?$/m`). */
  readyPattern: RegExp;
  /** Adapter static busy marker (AtomCode: `/\[AtomCode\] running…/`). */
  busyPattern?: RegExp;
  /** Override the grace window (tests). */
  graceMs?: number;
}

/** Find the LAST match index of a regex in a string, or -1. Non-global regexes
 *  are cloned with the `g` flag so repeated matches can be scanned. */
export function lastRegexMatchIndex(re: RegExp, s: string): number {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = g.exec(s)) !== null) {
    last = m.index;
    if (g.lastIndex === m.index) g.lastIndex++;
  }
  return last;
}

/**
 * Whether a lost terminal idle may be recovered from the runner final and the
 * rendered screen. Every signal must agree:
 *  - the detector still holds working (the real idle did not land);
 *  - the grace window elapsed since the trusted final;
 *  - the latest prompt anchor is visible;
 *  - no busy marker was painted AFTER that prompt. A queued successor turn's
 *    busy line is newer than the previous turn's prompt, so the last-prompt /
 *    last-busy ordering keeps a连发 queue from being released mid-successor.
 */
export function runnerIdleRecoveryShouldRelease(input: RunnerIdleRecoveryInput): boolean {
  const grace = input.graceMs ?? RUNNER_PROGRAM_STATUS_RECOVERY_MS;
  if (!input.heldWorking) return false;
  if (input.sinceFinalMs < grace) return false;
  const text = input.screenText;
  if (!text) return false;
  const readyAt = lastRegexMatchIndex(input.readyPattern, text);
  if (readyAt < 0) return false;
  if (input.busyPattern) {
    const busyAt = lastRegexMatchIndex(input.busyPattern, text);
    if (busyAt > readyAt) return false;
  }
  return true;
}
