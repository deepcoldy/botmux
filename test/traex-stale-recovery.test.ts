/**
 * TRAE post-terminal stale-OSC recovery for the unarmed-latch ordering
 * (review 6314548144 second-order finding). A `working` edge that lands after
 * the terminal revoked readiness leaves TraexNativeContinuationTracker's OSC-only
 * latch unarmed, so the old stale verdict returned 'stop' permanently and the
 * timer was never armed. These tests drive the REAL IdleDetector / trackers with
 * a fake clock and prove:
 *  - a late PREDECESSOR working (both terminal/working observation orders) is
 *    recoverable once transcript-close + OSC-silence + idle agree;
 *  - a REAL successor continuation vetoes release.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { TraexNativeContinuationTracker } from '../src/core/traex-native-continuation.js';
import { TraexTurnCompletionTracker } from '../src/services/traex-turn-completion.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import type { CodexBridgeEvent } from '../src/services/codex-transcript.js';
import {
  STALE_PROGRAM_STATUS_QUIET_MS,
  TRAEX_STALE_RECOVERY_MAX_MS,
  staleProgramStatusVerdict,
  traexStaleRecoveryWithinQuietWindow,
  traexTranscriptEndedForMs,
} from '../src/utils/stale-program-status.js';

const T0 = 1_000_000;

function userEvent(turnId: string, ts: number, uuid: string): CodexBridgeEvent {
  return { kind: 'user', sourceTurnId: turnId, timestampMs: ts, uuid } as CodexBridgeEvent;
}
function finalEvent(turnId: string, ts: number, uuid: string): CodexBridgeEvent {
  return { kind: 'assistant_final', sourceTurnId: turnId, timestampMs: ts, uuid } as CodexBridgeEvent;
}

describe('TRAE unarmed-latch stale-OSC recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('recovers a late predecessor working when the terminal closed first', () => {
    const detector = new IdleDetector(createTraexAdapter());
    const continuation = new TraexNativeContinuationTracker();
    const completion = new TraexTurnCompletionTracker();
    detector.reset({ inputCycle: true });

    // T1 opens and closes in the rollout before the late OSC working arrives.
    completion.observe([userEvent('t1', T0, 'u1')], 1);
    vi.setSystemTime(T0 + 100);
    completion.observe([finalEvent('t1', T0 + 100, 'f1')], 1);
    expect(completion.closedForMs(T0 + 100)).toBe(0);

    // Late OSC working after the terminal note, with readiness already revoked
    // (wasPromptReady=false) -> the OSC-only latch stays unarmed.
    vi.setSystemTime(T0 + 1_000);
    detector.observeProgramStatus({ state: 'working', app: 'traecli' } as any);
    continuation.observeProgramStatus({
      state: 'working', wasPromptReady: false,
      programStatusHeldWorking: detector.programStatusHeldWorking(),
      hasBotmuxTurnOwner: false, botmuxOperationInFlight: false,
    });
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(continuation.isActive(true)).toBe(false);
    expect(continuation.programStatusOnlyForMs(T0 + 62_000, true)).toBeUndefined();

    // Advance past the quiet window measured from the last OSC report.
    const now = T0 + 1_000 + STALE_PROGRAM_STATUS_QUIET_MS + 1_000;
    vi.setSystemTime(now);
    const heldWorking = detector.programStatusHeldWorking();
    const endedForMs = traexTranscriptEndedForMs({
      oscOnlyEndedForMs: continuation.programStatusOnlyForMs(now, heldWorking),
      lastClosedForMs: completion.closedForMs(now),
    });
    const verdict = staleProgramStatusVerdict({
      heldWorking,
      programStatusQuietMs: detector.programStatusQuietMs(now),
      transcriptEndedForMs: endedForMs,
      backgroundTasksRunning: 0,
    });
    expect(endedForMs).toBeDefined();
    expect(verdict).toBe('check-screen');
    // Viewport is idle in production; the detector release then succeeds.
    expect(detector.releaseStaleProgramStatus()).toBe(true);
  });

  it('recovers when the working report preceded the terminal close', () => {
    const detector = new IdleDetector(createTraexAdapter());
    const completion = new TraexTurnCompletionTracker();
    detector.reset({ inputCycle: true });

    // Working OSC at t0, then the rollout user/final close arrives at t100.
    detector.observeProgramStatus({ state: 'working', app: 'traecli' } as any);
    completion.observe([userEvent('t1', T0, 'u1')], 1);
    vi.setSystemTime(T0 + 100);
    completion.observe([finalEvent('t1', T0 + 100, 'f1')], 1);

    const now = T0 + STALE_PROGRAM_STATUS_QUIET_MS + 1_000;
    vi.setSystemTime(now);
    const heldWorking = detector.programStatusHeldWorking();
    const endedForMs = traexTranscriptEndedForMs({
      oscOnlyEndedForMs: undefined,
      lastClosedForMs: completion.closedForMs(now),
    });
    const verdict = staleProgramStatusVerdict({
      heldWorking,
      programStatusQuietMs: detector.programStatusQuietMs(now),
      transcriptEndedForMs: endedForMs,
      backgroundTasksRunning: 0,
    });
    expect(detector.programStatusQuietMs(now)).toBeGreaterThanOrEqual(STALE_PROGRAM_STATUS_QUIET_MS);
    expect(verdict).toBe('check-screen');
  });

  it('never clears a real successor continuation that is still open', () => {
    const detector = new IdleDetector(createTraexAdapter());
    const continuation = new TraexNativeContinuationTracker();
    const completion = new TraexTurnCompletionTracker();
    detector.reset({ inputCycle: true });

    completion.observe([userEvent('t1', T0, 'u1'), finalEvent('t1', T0 + 100, 'f1')], 1);
    // T2 task_started lands in the rollout (native wakeup, no Botmux owner).
    continuation.observeTranscriptLifecycle(
      [{ kind: 'started', turnId: 't2', rootTurnId: 't2' }],
      {},
      true,
    );
    detector.observeProgramStatus({ state: 'working', app: 'traecli' } as any);

    // The worker's release veto is exactly this open-continuation check.
    expect(continuation.hasTranscriptContinuation()).toBe(true);
    expect(continuation.isActive(true)).toBe(true);

    const now = T0 + STALE_PROGRAM_STATUS_QUIET_MS + 60_000;
    vi.setSystemTime(now);
    // Age/quiet signals alone would agree, but the open continuation is the
    // authoritative release veto the worker checks before any release call.
    const endedForMs = traexTranscriptEndedForMs({
      oscOnlyEndedForMs: continuation.programStatusOnlyForMs(now, true),
      lastClosedForMs: completion.closedForMs(now),
    });
    const verdict = staleProgramStatusVerdict({
      heldWorking: true,
      programStatusQuietMs: detector.programStatusQuietMs(now),
      transcriptEndedForMs: endedForMs,
      backgroundTasksRunning: 0,
    });
    expect(verdict).toBe('check-screen'); // age alone agrees...
    expect(continuation.hasTranscriptContinuation()).toBe(true); // ...but the worker veto holds
  });

  it('bounds retry by OSC silence and prefers the armed OSC-only anchor', () => {
    // Bound is measured from the last OSC report: 109s of silence (the
    // overlapping-episode probe) is still within the 180s window.
    expect(traexStaleRecoveryWithinQuietWindow(109_000)).toBe(true);
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS - 1)).toBe(true);
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS)).toBe(false);
    expect(traexStaleRecoveryWithinQuietWindow(Number.POSITIVE_INFINITY)).toBe(false);

    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: 5_000, lastClosedForMs: 90_000 })).toBe(5_000);
    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: undefined, lastClosedForMs: 90_000 })).toBe(90_000);
    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: undefined, lastClosedForMs: undefined })).toBeUndefined();
  });
});
