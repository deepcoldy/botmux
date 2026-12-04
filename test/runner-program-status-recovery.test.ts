import { describe, expect, it } from 'vitest';
import {
  RUNNER_PROGRAM_STATUS_RECOVERY_MS,
  runnerIdleRecoveryShouldRelease,
  lastRegexMatchIndex,
} from '../src/utils/runner-program-status-recovery.js';

const READY = /^›\r?$/m;
const BUSY = /\[AtomCode\] running…/;

describe('runnerIdleRecoveryShouldRelease (AtomCode lost terminal idle)', () => {
  it('releases only when working is held, grace elapsed, and the latest prompt is visible past the busy line', () => {
    // Normal turn end: boot prompt, busy line, streamed final text, fresh prompt.
    const settledScreen = [
      'AtomCode runner ready (atomcode ACP).',
      '›',
      '[AtomCode] running…',
      '│ echo:fast-1|mode=full',
      '›',
    ].join('\n');
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: RUNNER_PROGRAM_STATUS_RECOVERY_MS + 1,
      screenText: settledScreen,
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(true);
  });

  it('does not release when the real idle already cleared the hold', () => {
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: false,
      sinceFinalMs: 60_000,
      screenText: '›\n',
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(false);
  });

  it('waits out the grace window even with the prompt on screen', () => {
    const screen = '[AtomCode] running…\n│ echo:1\n›';
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: RUNNER_PROGRAM_STATUS_RECOVERY_MS - 1,
      screenText: screen,
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(false);
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: RUNNER_PROGRAM_STATUS_RECOVERY_MS,
      screenText: screen,
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(true);
  });

  it('does not release without a visible prompt anchor', () => {
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: 10_000,
      screenText: '[AtomCode] running…\nworking on it',
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(false);
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: 10_000,
      screenText: '',
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(false);
  });

  it('does not release when a queued successor repainted the busy line after the previous prompt', () => {
    // Queued burst: turn 1 prompt, then turn 2's busy line is the newest marker.
    const queuedScreen = [
      '›',
      '│ echo:q1',
      '›',
      '[AtomCode] running…',
    ].join('\n');
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: 10_000,
      screenText: queuedScreen,
      readyPattern: READY,
      busyPattern: BUSY,
    })).toBe(false);
  });

  it('admits when no busy pattern is configured and the prompt is the last anchor', () => {
    expect(runnerIdleRecoveryShouldRelease({
      heldWorking: true,
      sinceFinalMs: 10_000,
      screenText: 'some output\n›',
      readyPattern: READY,
    })).toBe(true);
  });

  it('lastRegexMatchIndex finds the final match for non-global patterns', () => {
    expect(lastRegexMatchIndex(READY, '›\ntext\n›')).toBe(7);
    expect(lastRegexMatchIndex(READY, 'no prompt here')).toBe(-1);
    // Global regexes are handled on a clone; the caller's regex lastIndex is untouched.
    const g = /x/g;
    expect(lastRegexMatchIndex(g, 'x x x')).toBe(4);
    expect(g.lastIndex).toBe(0);
  });
});
