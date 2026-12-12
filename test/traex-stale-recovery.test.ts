/**
 * TRAE stale-OSC recovery evidence ownership (review 6315179903 P2-1).
 *
 * A stale release may only use a transcript-terminal stamp that belongs to the
 * CURRENT working episode: the detector sets `transcriptTerminalObservedAtMs` on
 * a terminal and CLEARS it on the next accepted busy event. An unbound
 * predecessor "last close" must not be lent to a successor whose own first
 * rollout record has not landed. These tests drive the REAL IdleDetector and
 * the pure evidence helper with a fake clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import {
  STALE_PROGRAM_STATUS_QUIET_MS,
  TRAEX_STALE_RECOVERY_MAX_MS,
  staleProgramStatusVerdict,
  traexStaleRecoveryWithinQuietWindow,
  traexTranscriptEndedForMs,
} from '../src/utils/stale-program-status.js';

const T0 = 1_000_000;

describe('TRAE stale recovery epoch-bound terminal evidence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('binds the terminal to the working episode when working precedes terminal', () => {
    const detector = new IdleDetector(createTraexAdapter());
    detector.reset({ inputCycle: true });

    // Working starts the episode (clears any prior stamp).
    detector.observeProgramStatus({ state: 'working', app: 'traecli' } as any);
    expect(detector.transcriptTerminalObservedAgeMs(T0 + 100)).toBeUndefined();

    // The rollout terminal for THIS turn is observed afterwards (OSC done lost).
    vi.setSystemTime(T0 + 1_000);
    detector.noteTranscriptTerminal();

    const now = T0 + 1_000 + STALE_PROGRAM_STATUS_QUIET_MS + 5_000;
    vi.setSystemTime(now);
    const age = detector.transcriptTerminalObservedAgeMs(now);
    expect(age).toBeGreaterThanOrEqual(STALE_PROGRAM_STATUS_QUIET_MS);

    const endedForMs = traexTranscriptEndedForMs({
      oscOnlyEndedForMs: undefined,
      boundTerminalAgeMs: age,
    });
    const verdict = staleProgramStatusVerdict({
      heldWorking: true,
      programStatusQuietMs: detector.programStatusQuietMs(now),
      transcriptEndedForMs: endedForMs,
      backgroundTasksRunning: 0,
    });
    expect(verdict).toBe('check-screen');
    expect(detector.releaseStaleProgramStatus()).toBe(true);
  });

  it('does NOT lend a predecessor close to a working that arrived after the terminal', () => {
    const detector = new IdleDetector(createTraexAdapter());
    detector.reset({ inputCycle: true });

    // Predecessor terminal observed first (stamp set).
    detector.noteTranscriptTerminal();
    expect(detector.transcriptTerminalObservedAgeMs(T0 + 100)).toBe(100);

    // The next working (a possible successor whose task_started is not flushed
    // yet) clears the epoch stamp.
    vi.setSystemTime(T0 + 1_000);
    detector.observeProgramStatus({ state: 'working', app: 'traecli' } as any);
    expect(detector.transcriptTerminalObservedAgeMs(T0 + 1_000)).toBeUndefined();

    // Even past the quiet window, there is no BOUND terminal evidence, so the
    // stale verdict must stop (the worker keeps holding + retrying), never release.
    const now = T0 + 1_000 + STALE_PROGRAM_STATUS_QUIET_MS + 5_000;
    vi.setSystemTime(now);
    const endedForMs = traexTranscriptEndedForMs({
      oscOnlyEndedForMs: undefined,
      boundTerminalAgeMs: detector.transcriptTerminalObservedAgeMs(now),
    });
    expect(endedForMs).toBeUndefined();
    const verdict = staleProgramStatusVerdict({
      heldWorking: detector.programStatusHeldWorking(),
      programStatusQuietMs: detector.programStatusQuietMs(now),
      transcriptEndedForMs: endedForMs,
      backgroundTasksRunning: 0,
    });
    expect(verdict).toBe('stop');
  });

  it('prefers the armed OSC-only anchor over the bound stamp', () => {
    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: 5_000, boundTerminalAgeMs: 90_000 })).toBe(5_000);
    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: undefined, boundTerminalAgeMs: 90_000 })).toBe(90_000);
    expect(traexTranscriptEndedForMs({ oscOnlyEndedForMs: undefined, boundTerminalAgeMs: undefined })).toBeUndefined();
  });

  it('bounds retry by OSC silence from the last report (resets per working cycle)', () => {
    expect(traexStaleRecoveryWithinQuietWindow(109_000)).toBe(true);
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS - 1)).toBe(true);
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS)).toBe(false);
    expect(traexStaleRecoveryWithinQuietWindow(Number.POSITIVE_INFINITY)).toBe(false);
  });
});
