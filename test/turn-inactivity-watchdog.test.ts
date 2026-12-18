import { describe, expect, it } from 'vitest';
import {
  TurnInactivityWatchdog,
  normalizeTurnInactivityTimeoutMs,
  softTurnInactivityTimeoutMs,
} from '../src/services/turn-inactivity-watchdog.js';

const turn = { turnId: 'om_turn_1', dispatchAttempt: 2 };

describe('turn inactivity config normalization', () => {
  it.each([undefined, null, 0, -1, 1.5, '60000', Number.MAX_SAFE_INTEGER])(
    'disables the watchdog for invalid value %j',
    value => expect(normalizeTurnInactivityTimeoutMs(value)).toBeUndefined(),
  );

  it('keeps a positive integer within the timer bound', () => {
    expect(normalizeTurnInactivityTimeoutMs(600_000)).toBe(600_000);
  });

  it('uses half of the hard threshold for the observable warning', () => {
    expect(softTurnInactivityTimeoutMs(600_000)).toBe(300_000);
  });
});

describe('TurnInactivityWatchdog', () => {
  it('is inert when no timeout is configured', () => {
    const watchdog = new TurnInactivityWatchdog(undefined);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0);
    expect(watchdog.poll(10_000_000)).toEqual([]);
    expect(watchdog.size()).toBe(0);
  });

  it('warns once at the soft threshold and converges at the hard threshold', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0, 'model');

    expect(watchdog.poll(4_999)).toEqual([]);
    const soft = watchdog.poll(5_000);
    expect(soft).toHaveLength(1);
    expect(soft[0]).toMatchObject({ action: 'soft_warning', ...turn, idleMs: 5_000, lastStage: 'model' });
    expect(watchdog.poll(7_500)).toEqual([]);

    const hard = watchdog.poll(10_000);
    expect(hard).toHaveLength(1);
    expect(hard[0]).toMatchObject({ action: 'hard_timeout', ...turn, idleMs: 10_000, lastStage: 'model' });
    expect(hard[0]?.softWarningDue).toBeUndefined();
    expect(watchdog.size()).toBe(0);
    expect(watchdog.poll(20_000)).toEqual([]);
  });

  it('emits a skipped soft warning when a clock jump lands directly past the hard threshold', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0);
    const events = watchdog.poll(30_000);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'hard_timeout', softWarningDue: true });
  });

  it('never kills a long task that keeps producing tool events', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0, 'model');
    let now = 0;
    for (let i = 0; i < 120; i += 1) {
      now += 20_000;
      watchdog.noteActivity(turn.turnId, turn.dispatchAttempt, now, 'tool');
      expect(watchdog.poll(now)).toEqual([]);
    }
    expect(watchdog.snapshot(turn.turnId, turn.dispatchAttempt)).toMatchObject({ lastStage: 'tool' });
  });

  it('re-arms after activity following a soft warning', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0);
    expect(watchdog.poll(5_000)[0]?.action).toBe('soft_warning');
    watchdog.noteActivity(turn.turnId, turn.dispatchAttempt, 6_000, 'tool');
    expect(watchdog.poll(10_999)).toEqual([]);
    expect(watchdog.poll(11_000)[0]).toMatchObject({ action: 'soft_warning', lastStage: 'tool' });
    expect(watchdog.poll(16_000)[0]).toMatchObject({ action: 'hard_timeout', idleMs: 10_000 });
  });

  it('keeps turn and dispatch attempts isolated', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start('om_other', 1, 0);
    watchdog.start(turn.turnId, 2, 0);
    watchdog.noteActivity(turn.turnId, 1, 9_000); // wrong attempt: ignored
    expect(watchdog.poll(10_000).map(event => [event.turnId, event.dispatchAttempt])).toEqual([
      ['om_other', 1],
      [turn.turnId, 2],
    ]);
  });

  it('settles only the exact episode and clears on terminal', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, 1, 0);
    watchdog.start(turn.turnId, 2, 0);
    watchdog.settle(turn.turnId, 1);
    expect(watchdog.snapshot(turn.turnId, 1)).toBeUndefined();
    expect(watchdog.snapshot(turn.turnId, 2)).toBeDefined();
    watchdog.settle(turn.turnId, 2);
    expect(watchdog.size()).toBe(0);
  });

  it('accepts ready-settle only after a post-arm ready-to-busy edge', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0, 'submitting', true);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, true)).toBe(false);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, false)).toBe(false);
    expect(watchdog.snapshot(turn.turnId, turn.dispatchAttempt)?.seenBusy).toBe(true);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, true)).toBe(true);
  });

  it('ignores a predecessor busy level and its first ready edge', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0, 'submitting', false);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, false)).toBe(false);
    expect(watchdog.snapshot(turn.turnId, turn.dispatchAttempt)?.seenBusy).toBe(false);
    // The predecessor becomes ready: this is not the new turn's completion.
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, true)).toBe(false);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, false)).toBe(false);
    expect(watchdog.snapshot(turn.turnId, turn.dispatchAttempt)?.seenBusy).toBe(true);
    expect(watchdog.observePromptReady(turn.turnId, turn.dispatchAttempt, true)).toBe(true);
  });

  it('real activity marks the episode busy', () => {
    const watchdog = new TurnInactivityWatchdog(10_000);
    watchdog.start(turn.turnId, turn.dispatchAttempt, 0);
    watchdog.noteActivity(turn.turnId, turn.dispatchAttempt, 1_000, 'tool');
    expect(watchdog.snapshot(turn.turnId, turn.dispatchAttempt)?.seenBusy).toBe(true);
  });

  it('lets PTY output prove busy only when the episode was armed at an idle prompt', () => {
    const idle = new TurnInactivityWatchdog(10_000);
    idle.start(turn.turnId, turn.dispatchAttempt, 0, 'submitting', true);
    idle.notePtyActivity(turn.turnId, turn.dispatchAttempt, 123);
    expect(idle.snapshot(turn.turnId, turn.dispatchAttempt)).toMatchObject({ seenBusy: true, lastActivityAtMs: 123 });

    const predecessorBusy = new TurnInactivityWatchdog(10_000);
    predecessorBusy.start(turn.turnId, turn.dispatchAttempt, 0, 'submitting', false);
    predecessorBusy.notePtyActivity(turn.turnId, turn.dispatchAttempt, 123);
    expect(predecessorBusy.snapshot(turn.turnId, turn.dispatchAttempt)).toMatchObject({ seenBusy: false, lastActivityAtMs: 123 });
  });
});
