/**
 * OSC 7501 authority mode on IdleDetector.
 *
 * Screen quiescence stays in charge until the first accepted report. After
 * that, only the folded records move idle: a prompt redraw cannot reopen a
 * finished turn, and `blocked` must not complete one.
 *
 * Run: bun x vitest run test/program-status-idle.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  IdleDetector,
  PROGRAM_STATUS_FALLBACK_MS,
} from '../src/utils/idle-detector.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';

function makeCli(): CliAdapter {
  return {
    id: 'test-cli',
    resolvedBin: '/usr/bin/test-cli',
    buildArgs: () => [],
    writeInput: async () => {},
    readyPattern: /❯/,
    systemHints: [],
    altScreen: false,
  };
}

describe('IdleDetector program status', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('keeps heuristics until the first accepted report', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.feed('prompt ❯');
    vi.advanceTimersByTime(2_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('screen');
    expect(detector.programStatusActive()).toBe(false);
    detector.dispose();
  });

  it('holds working through a long quiet redraw and completes on done', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    const busy = vi.fn();
    detector.onIdle(idle);
    detector.onBusy(busy);

    detector.observeProgramStatus({ state: 'working', progress: 10 });
    detector.feed('still thinking ❯');
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(idle).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();

    detector.observeProgramStatus({ state: 'working', progress: 40 });
    expect(idle).not.toHaveBeenCalled();

    detector.observeProgramStatus({ state: 'done' });
    expect(idle).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledWith('program-status');

    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(10_000);
    expect(idle).toHaveBeenCalledTimes(1);

    detector.observeProgramStatus({ state: 'working' });
    expect(busy).toHaveBeenCalledTimes(1);
    detector.dispose();
  });

  it('does not complete a turn on blocked, including an unrecognized kind', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({
      state: 'blocked',
      kind: 'permission',
      msg: 'Allow this edit?',
    });
    vi.advanceTimersByTime(10_000);
    expect(cb).not.toHaveBeenCalled();
    expect(detector.programStatusBlock()).toEqual({
      kind: 'permission',
      msg: 'Allow this edit?',
    });

    detector.observeProgramStatus({ state: 'blocked', kind: 'other', msg: 'wait' });
    expect(detector.programStatusBlock()).toEqual({ msg: 'wait' });
    expect(cb).not.toHaveBeenCalled();
    detector.dispose();
  });

  it('keeps the session busy while any child is working or blocked', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'working', id: 'agent/1' });
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).not.toHaveBeenCalled();

    detector.observeProgramStatus({
      state: 'blocked',
      id: 'agent/1',
      kind: 'question',
      msg: 'Which file?',
    });
    expect(cb).not.toHaveBeenCalled();
    expect(detector.programStatusBlock()).toEqual({
      kind: 'question',
      msg: 'Which file?',
    });

    detector.observeProgramStatus({ state: 'clear', id: 'agent' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    expect(detector.programStatusBlock()).toBeNull();
    detector.dispose();
  });

  it('defers previous Claude summaries across a late child clear until fresh work completes', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working', id: 'agent' });
    detector.observeProgramStatus({ state: 'done', msg: 'Previous answer' });
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'done', id: 'agent' });
    expect(idle).toHaveBeenCalledTimes(1);

    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'Previous summary' });
    detector.observeProgramStatus({ state: 'clear', id: 'agent' });
    detector.observeProgramStatus({ state: 'done', msg: 'Revised previous summary' });
    expect(defer).toHaveBeenCalledTimes(2);
    expect(idle).toHaveBeenCalledTimes(1);

    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'Current answer' });
    expect(defer).toHaveBeenCalledTimes(2);
    expect(idle).toHaveBeenCalledTimes(2);
    expect(idle).toHaveBeenLastCalledWith('program-status');
    detector.dispose();
  });

  it('honors a native Claude terminal once the owning write no longer defers', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'done', msg: 'Previous answer' });
    detector.reset({ inputCycle: true });
    const idle = vi.fn();
    detector.onIdle(idle);
    const defer = vi.fn(() => false);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'Current answer' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it.each([
    ['a bare done', { msg: undefined }],
    ['an unchanged summary', {}],
    ['a different app', { app: 'another-app', msg: 'Current answer' }],
    ['a different kind', { kind: 'summary', msg: 'Current answer' }],
    ['different progress', { progress: 100, msg: 'Current answer' }],
  ] as const)('publishes %s without treating it as a previous Claude summary', (_name, update) => {
    const detector = new IdleDetector(makeCli());
    const previous = { state: 'done', app: 'claude-code', msg: 'Previous answer' } as const;
    detector.observeProgramStatus(previous);
    detector.reset({ inputCycle: true });
    const idle = vi.fn();
    detector.onIdle(idle);
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);

    detector.observeProgramStatus({ ...previous, ...update });

    expect(defer).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('does not carry a previous Claude done through two writes with no intervening report', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'done', msg: 'Previous answer' });
    const defer = vi.fn(() => true);
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(defer);
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(defer);

    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'done', msg: 'Answer to the second write' });
    expect(defer).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('does not deliver an old summary to a write started by the transcript drain', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'done' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => {
      detector.reset({ inputCycle: true });
      return false;
    });
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'done', msg: 'Previous result' });
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('defers the done of a turn that was still working when the next write landed', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });

    // The previous turn already delivered its final answer, so the next IM
    // message is written as a fresh turn before Claude reports done.
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'working', msg: 'Wrapping up' });
    detector.observeProgramStatus({ state: 'done', msg: 'Previous answer' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();

    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'Current answer' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it.each([
    ['working', { state: 'working' }],
    ['blocked', { state: 'blocked', kind: 'permission' }],
  ] as const)('leaves a deferred predecessor done ready for the bounded recheck (root %s at write)', (_name, atWrite) => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus(atWrite);
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'Answer' });
    expect(idle).not.toHaveBeenCalled();
    // The write's start-grace recheck publishes ready unless the CLI is busy;
    // a fast or absorbed turn reports no further done of its own.
    expect(detector.programStatusHeldBusy()).toBe(false);
    expect(detector.programStatusBlock()).toBeNull();
    detector.fireIdle();
    expect(idle).toHaveBeenCalledOnce();
    detector.dispose();
  });

  it.each(['idle', 'error'] as const)('defers a predecessor that ends with %s', (state) => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state, msg: 'Previous turn' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'Current answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('publishes the done once the owning write no longer defers it', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const idle = vi.fn();
    detector.onIdle(idle);
    const defer = vi.fn(() => false);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'Current answer' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('does not guard writes made without a pending Claude submission', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.noteClaudePtyWrite();
    detector.observeProgramStatus({ state: 'done', msg: 'Answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('drops the guard when a later write starts a new input cycle', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'Previous answer' });
    expect(defer).toHaveBeenCalledOnce();

    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(defer);
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'done', msg: 'Answer to the second write' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // R2 CHANGES_REQUESTED (review 6209048255): the pending-predecessor hold
  // must survive the first folded root terminal. A second predecessor root
  // terminal (revised summary / following idle) or a child record closing /
  // clearing drives applyProgramStatus and must not publish the stale folded
  // root while the owning write is still unconfirmed.
  it.each([
    ['a revised root done after the first deferred done', (d: IdleDetector) => {
      d.observeProgramStatus({ state: 'done', msg: 'A answer v1' });
      d.observeProgramStatus({ state: 'done', msg: 'A answer v2 revised summary' });
    }],
    ['a root idle after the first deferred done', (d: IdleDetector) => {
      d.observeProgramStatus({ state: 'done', msg: 'A answer' });
      d.observeProgramStatus({ state: 'idle' });
    }],
    ['a working child closes after the folded root done', (d: IdleDetector) => {
      d.observeProgramStatus({ state: 'working', id: 'agent/1' });
      d.observeProgramStatus({ state: 'done', msg: 'A root' });
      d.observeProgramStatus({ state: 'done', id: 'agent/1' });
    }],
    ['a blocked child clears after the folded root done', (d: IdleDetector) => {
      d.observeProgramStatus({ state: 'blocked', id: 'q/1', kind: 'permission', msg: 'Allow?' });
      d.observeProgramStatus({ state: 'done', msg: 'A root' });
      d.observeProgramStatus({ state: 'clear', id: 'q/1' });
    }],
  ] as const)('keeps holding the predecessor terminal through %s', (_name, predecessorSequence) => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    // Production-faithful defer gate in the unconfirmed-write window: the
    // real closure runs detector.reset() before arming its bounded recheck.
    const defer = vi.fn(() => { detector.reset(); return true; });
    detector.noteClaudePtyWrite(defer);
    predecessorSequence(detector);
    expect(idle).not.toHaveBeenCalled();
    // Positive control: the new turn's own root busy supersedes the hold;
    // its terminal then publishes exactly one program-status edge.
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'B answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('clears an unconsumed predecessor hold when a new input cycle starts', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    // A new write cycle starts before any predecessor terminal arrives.
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'done', msg: 'old predecessor' });
    expect(defer).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('releases the hold at a later root terminal once the owning write no longer defers', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn()
      .mockReturnValueOnce(true)  // first terminal: submission unconfirmed -> fold
      .mockReturnValueOnce(false); // second terminal: confirmed/grace expired -> publish
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'A answer v1' });
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'done', msg: 'A answer v2' });
    expect(defer).toHaveBeenCalledTimes(2);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('keeps the armed hold when a later defer-less write follows', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.noteClaudePtyWrite();
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    detector.dispose();
  });

  // Real worker order for every queued item: beginCliWriteCycle() runs
  // reset({ inputCycle: true }) immediately before the literal-write hook that
  // calls noteClaudePtyWrite. The second, defer-less (type-ahead) write must
  // inherit the guard across that reset rather than find it already cleared.
  it('inherits the hold across the per-write input-cycle reset before a defer-less write', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true }); // item B: beginCliWriteCycle
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);    // B arms the hold
    detector.reset({ inputCycle: true }); // item C: beginCliWriteCycle clears it
    detector.noteClaudePtyWrite();        // C is a defer-less type-ahead write
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    detector.dispose();
  });

  it('does not carry the hold past a terminal that arrives before the next write adopts it', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.reset({ inputCycle: true });
    // The predecessor terminal settles the old cycle before C's write hook.
    detector.observeProgramStatus({ state: 'done', msg: 'old predecessor' });
    expect(defer).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    // The stale carry must not be adopted by a later defer-less write.
    detector.noteClaudePtyWrite();
    detector.observeProgramStatus({ state: 'done', msg: 'later terminal' });
    expect(defer).not.toHaveBeenCalled();
    detector.dispose();
  });

  // Production topology: flushPending calls beginCliWriteCycle() at flush entry
  // and again immediately before the item's literal-write hook, so one write
  // sees two inputCycle resets before noteClaudePtyWrite. The carry must survive
  // both; reset count alone cannot mark it stale.
  it('inherits the hold across the flush-entry and per-item double reset', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true }); // B
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer); // B arms
    detector.reset({ inputCycle: true }); // C flush entry (worker.ts flushPending)
    detector.reset({ inputCycle: true }); // C per-item (worker.ts item loop)
    detector.noteClaudePtyWrite(); // C defer-less type-ahead
    detector.observeProgramStatus({ state: 'done', msg: 'predecessor' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    detector.dispose();
  });

  // A write refused after its resets but before the write hook leaves no note
  // to adopt the carry; the next root terminal settles the old cycle normally
  // instead of consulting the old defer.
  it('publishes when a terminal arrives after double reset with no adopting write', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.reset({ inputCycle: true }); // flush entry
    detector.reset({ inputCycle: true }); // per-item, then the write is refused
    detector.observeProgramStatus({ state: 'done', msg: 'old predecessor' });
    expect(defer).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // A folded terminal that exists before the two production resets must keep
  // its root record through BOTH resets (the second sees the guard in the
  // carry slot), so the watchdog release still has a terminal to publish.
  it('keeps the folded root record across both resets and publishes at the watchdog bound', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor A' }); // folded
    detector.reset({ inputCycle: true }); // C flush entry
    detector.reset({ inputCycle: true }); // C per-item
    detector.noteClaudePtyWrite(); // C adopts the carry
    vi.advanceTimersByTime(1000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // If the write is refused before its note and no new OSC arrives, the
  // carried guard still has to fail open at the original monotonic deadline;
  // the pending state must keep a live watchdog instead of suppressing forever.
  it('fail-opens an unadopted pending carry at the watchdog bound', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor A' }); // folded
    detector.reset({ inputCycle: true }); // write refused before note
    vi.advanceTimersByTime(1000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // A defer-bearing replacement write that discards a folded carry but cannot
  // arm a fresh hold (root already terminal) must not leave the preserved root
  // terminal as an orphan blocking the empty-table authority fallback. The
  // 15s fallback exits authority and the 2s quiescence then publishes screen idle.
  it('restores the bounded fallback when a defer-bearing write drops a folded carry', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor A' }); // folded
    detector.reset({ inputCycle: true }); // preserves folded root; no empty fallback
    detector.noteClaudePtyWrite(() => true); // new defer drops carry; root terminal
    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(17_000); // 15s authority fallback + 2s quiescence
    expect(idle).toHaveBeenCalledExactlyOnceWith('screen');
    detector.dispose();
  });

  // A production-faithful defer gate calls reset() (no inputCycle) on each
  // guarded terminal. On the second folded terminal that reset temporarily
  // empties the table and arms the 15s authority fallback; the fold must cancel
  // it so the fallback cannot tear the guard down before the hold watchdog.
  it('cancels the authority fallback when a terminal is folded under a live hold', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '60000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    const defer = vi.fn(() => { detector.reset(); return true; });
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'v1' });
    detector.observeProgramStatus({ state: 'done', msg: 'v2 revised' }); // folds again
    vi.advanceTimersByTime(15_000); // would be the authority fallback bound
    expect(detector.programStatusActive()).toBe(true);
    detector.observeProgramStatus({ state: 'idle' }); // late predecessor terminal
    expect(idle).not.toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  // When a defer-bearing replacement drops a folded carry while a busy child
  // remains, the retained root terminal must survive until the child closes so
  // the child closure publishes it; deleting the root strands authority.
  it('keeps the folded root for child closure when a replacement drops the carry', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working', id: 'agent/1' });
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'predecessor root' }); // fold
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true); // replacement drops carry; child busy
    detector.observeProgramStatus({ state: 'done', id: 'agent/1' }); // child drains
    detector.feed('ready ❯');
    vi.advanceTimersByTime(30_000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // Retaining a busy blocked child for later drain must keep its cached block
  // DTO; releasing the carry must recompute info rather than wipe it.
  it('keeps the blocked child DTO when a replacement drops the carry', () => {
    const detector = new IdleDetector(makeCli());
    detector.observeProgramStatus({ state: 'blocked', id: 'q/1', kind: 'question', msg: 'Which?' });
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done' }); // fold with blocked child busy
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true); // replacement drops carry
    expect(detector.programStatusBlock()).toEqual({ kind: 'question', msg: 'Which?' });
    detector.dispose();
  });

  // A plain reset() (the production defer gate calls reset() with no argument)
  // after a fold must also preserve the folded root: otherwise the empty table
  // arms the 15s fallback and publishes screen idle around 17s, before the
  // longer hold watchdog (20s here) can bound the release.
  it('does not let a post-fold plain reset release the guard before the watchdog (active)', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '20000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A' }); // folded, active hold
    detector.reset(); // plain reset after fold
    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(17_000);
    expect(idle).not.toHaveBeenCalled();
    expect(detector.programStatusActive()).toBe(true);
    vi.advanceTimersByTime(3_000); // reach the original 20s watchdog bound
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // Same guarantee when the folded guard is already in the carry slot.
  it('does not let a post-fold plain reset release the guard before the watchdog (carry)', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '20000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A' }); // folded
    detector.reset({ inputCycle: true }); // -> carry
    detector.reset(); // plain reset while pending
    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(17_000);
    expect(idle).not.toHaveBeenCalled();
    expect(detector.programStatusActive()).toBe(true);
    vi.advanceTimersByTime(3_000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // After a post-fold plain reset preserves the root, an explicit
  // releasePredecessorHold() must still hand the terminal back to a bounded
  // release path instead of clearing the guard/timer and stranding authority.
  it('re-drives the preserved terminal via fallback on explicit release (active)', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A' }); // folded
    detector.reset(); // plain reset preserves root
    detector.releasePredecessorHold();
    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(17_000); // 15s fallback + 2s quiescence
    expect(idle).toHaveBeenCalledExactlyOnceWith('screen');
    detector.dispose();
  });

  it('re-drives the preserved terminal via fallback on explicit release (carry)', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A' }); // folded
    detector.reset({ inputCycle: true }); // -> carry
    detector.reset(); // plain reset while pending
    detector.releasePredecessorHold();
    detector.feed('prompt redraw ❯');
    vi.advanceTimersByTime(17_000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('screen');
    detector.dispose();
  });

  // A root busy report that arrives while a FOLDED guard is sitting in the
  // reset carry (before the next write adopts it) is the successor turn's own
  // start evidence and must invalidate the stale folded carry. Otherwise the
  // adoption re-folds the successor's terminal and delays its idle edge.
  it('invalidates a folded carry when successor root busy arrives before adoption', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer);
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor A' }); // fold
    detector.reset({ inputCycle: true }); // folded hold -> carry
    detector.observeProgramStatus({ state: 'working', msg: 'Successor B start' });
    detector.noteClaudePtyWrite(); // defer-less write adopts... nothing stale
    detector.observeProgramStatus({ state: 'done', msg: 'Successor B done' });
    expect(defer).toHaveBeenCalledOnce(); // only the original fold consulted it
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // A non-folded carry must survive a root busy re-report: that working may
  // still be the predecessor wrapping up before its first terminal.
  it('keeps a non-folded carry across a root busy report before adoption', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const defer = vi.fn(() => true);
    detector.noteClaudePtyWrite(defer); // folded=false
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', msg: 'predecessor still working' });
    detector.noteClaudePtyWrite();
    detector.observeProgramStatus({ state: 'done', msg: 'Predecessor late' });
    expect(defer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    detector.dispose();
  });

  it('keeps the hold when defer re-arms a fresh predecessor guard re-entrantly', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    const secondDefer = vi.fn(() => false);
    const firstDefer = vi.fn(() => {
      // The transcript drain drives another write inside the defer gate.
      detector.noteClaudePtyWrite(secondDefer);
      return true;
    });
    detector.noteClaudePtyWrite(firstDefer);
    detector.observeProgramStatus({ state: 'done', msg: 'A' });
    expect(firstDefer).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    // The re-armed guard owns the next terminal; its gate no longer defers,
    // so that terminal takes the ordinary publish path.
    detector.observeProgramStatus({ state: 'done', msg: 'C' });
    expect(secondDefer).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('lets the bounded start-grace recheck fireIdle take over a folded hold', () => {
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'working', id: 'agent/1' });
    detector.observeProgramStatus({ state: 'done', msg: 'A root' });
    // The child closure would previously publish the folded root terminal.
    detector.observeProgramStatus({ state: 'done', id: 'agent/1' });
    expect(idle).not.toHaveBeenCalled();
    expect(detector.programStatusHeldBusy()).toBe(false);
    // The worker recheck's non-busy path calls fireIdle().
    detector.fireIdle();
    expect(idle).toHaveBeenCalledExactlyOnceWith('external');
    detector.dispose();
  });

  // R4 P2 (review 6209133443): the folded hold must gate EVERY
  // program-status publish outlet, not only applyProgramStatus.
  function heldFoldedDetector(cli: CliAdapter = makeCli()): { detector: IdleDetector; idle: ReturnType<typeof vi.fn> } {
    const detector = new IdleDetector(cli);
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    // Production-faithful defer gate in the unconfirmed-write window.
    detector.noteClaudePtyWrite(() => { detector.reset(); return true; });
    detector.observeProgramStatus({ state: 'done', msg: 'A folded terminal' });
    return { detector, idle };
  }

  it('withholds seedReadyEvidence program-status republish while the hold is folded', () => {
    const { detector, idle } = heldFoldedDetector();
    expect(detector.seedReadyEvidence(true)).toBe(true);
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'B answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('withholds resetReadyEvidence republish while the hold is folded', () => {
    const { detector, idle } = heldFoldedDetector();
    detector.resetReadyEvidence();
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'B answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('withholds publishHeldProgramStatusTerminal driven by startup banner completion while folded', () => {
    const cli: CliAdapter = { ...makeCli(), startupPendingPattern: /loading/i, startupReadyPattern: /❯/ };
    const { detector, idle } = heldFoldedDetector(cli);
    expect(detector.observeStartupScreen('model loading')).toBe(false);
    expect(detector.observeStartupScreen('ready ❯')).toBe(true);
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'done', msg: 'B answer' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('watchdog releases a folded hold and re-drives the terminal after the bound', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A' });
    expect(idle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('watchdog clears the hold while busy so a later child closure publishes', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'working', id: 'agent/1' });
    detector.observeProgramStatus({ state: 'done', msg: 'A root' });
    expect(idle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    // Watchdog fires while the child is still busy: no publish, hold released.
    expect(idle).not.toHaveBeenCalled();
    detector.observeProgramStatus({ state: 'done', id: 'agent/1' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('keeps the original watchdog deadline when the hold is carried across a cycle reset', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    vi.advanceTimersByTime(300);
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(); // adopt the carry with 700ms left
    detector.observeProgramStatus({ state: 'done', msg: 'A root' });
    vi.advanceTimersByTime(699); // t=999 from the first arm
    expect(idle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); // t=1000: original bound, not a fresh full window
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  // The watchdog tracks a monotonic deadline, so a backward wall-clock step
  // (Date/setSystemTime) must not extend its relative bound. The carry re-arms
  // the remaining monotonic span at adoption.
  it('keeps the relative watchdog bound across a wall-clock rollback while carried', () => {
    vi.stubEnv('BOTMUX_TEST_PREDECESSOR_HOLD_MS', '1000');
    vi.setSystemTime(1_000_000);
    const detector = new IdleDetector(makeCli());
    const idle = vi.fn();
    detector.onIdle(idle);
    detector.observeProgramStatus({ state: 'working' });
    detector.reset({ inputCycle: true });
    detector.noteClaudePtyWrite(() => true);
    detector.observeProgramStatus({ state: 'done', msg: 'A root' });
    vi.advanceTimersByTime(200);
    detector.reset({ inputCycle: true });
    vi.setSystemTime(400_000); // wall clock steps back 600s; monotonic clock stays at 200
    detector.noteClaudePtyWrite(); // adopt and re-arm the ~800ms monotonic remainder
    vi.advanceTimersByTime(800); // total relative elapsed since arm = 1000ms
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('releasePredecessorHold lets a later root terminal publish without waiting for the watchdog', () => {
    const { detector, idle } = heldFoldedDetector();
    detector.releasePredecessorHold();
    detector.observeProgramStatus({ state: 'done', msg: 'A revised summary' });
    expect(idle).toHaveBeenCalledExactlyOnceWith('program-status');
    detector.dispose();
  });

  it('publishes error as a terminal edge and keeps the message', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'error', msg: 'rate limited' });
    expect(cb).toHaveBeenCalledWith('program-status');
    expect(detector.programStatusError()).toBe('rate limited');
    detector.dispose();
  });

  it('ignores a malformed id and strips controls and bidi from msg', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle', id: 'not a path' });
    expect(cb).not.toHaveBeenCalled();
    expect(detector.programStatusActive()).toBe(false);

    detector.observeProgramStatus({
      state: 'blocked',
      kind: 'question',
      msg: 'line\nbreak\u202ego',
    });
    expect(cb).not.toHaveBeenCalled();
    expect(detector.programStatusActive()).toBe(true);
    expect(detector.programStatusBlock()).toEqual({
      kind: 'question',
      msg: 'linebreakgo',
    });

    detector.observeProgramStatus({ state: 'done', msg: '\n\u202e' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('does not let fireIdle flush a turn that still has a working or blocked record', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'working', id: 'agent/1' });
    detector.observeProgramStatus({
      state: 'blocked',
      kind: 'question',
      msg: 'Which file?',
    });
    detector.fireIdle();
    expect(cb).not.toHaveBeenCalled();

    detector.observeProgramStatus({ state: 'clear', id: 'agent/1' });
    detector.fireIdle();
    expect(cb).not.toHaveBeenCalled();

    detector.observeProgramStatus({ state: 'idle' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');

    detector.reset();
    detector.fireIdle();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenLastCalledWith('external');
    detector.dispose();
  });

  it('keeps the root record when child records exceed the cap', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 64; i++) {
      detector.observeProgramStatus({ state: 'working', id: `c${i}` });
    }
    expect(cb).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 64; i++) {
      detector.observeProgramStatus({ state: 'clear', id: `c${i}` });
    }
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenLastCalledWith('program-status');
    detector.dispose();
  });

  it('holds a terminal report while the startup banner is still loading', () => {
    const detector = new IdleDetector({
      ...makeCli(),
      startupPendingPattern: /LOADING/,
      startupReadyPattern: /READY/,
    });
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.feed('LOADING model');
    expect(detector.isStartupPending()).toBe(true);

    detector.observeProgramStatus({ state: 'idle' });
    expect(detector.isStartupPending()).toBe(true);
    expect(cb).not.toHaveBeenCalled();

    detector.feed('READY ❯');
    expect(detector.isStartupPending()).toBe(false);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('keeps an untrusted startup terminal report off the prompt-ready path until another idle proves startup', () => {
    const detector = new IdleDetector({ ...makeCli(), programStatusStartupIdleUntrusted: true });
    const cb = vi.fn();
    detector.onIdle(cb);
    for (const state of ['idle', 'done', 'error'] as const) {
      detector.observeProgramStatus({ state });
      detector.observeProgramStatus({ state, id: 'child' });
    }
    expect(cb).not.toHaveBeenCalled();
    expect(detector.programStatusActive()).toBe(false);
    expect(detector.programStatusQuietMs()).toBe(Number.POSITIVE_INFINITY);

    // Startup readiness stays on the screen heuristics.
    detector.feed('prompt ❯');
    vi.advanceTimersByTime(2_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('screen');

    // After that first idle, a terminal report is authoritative again.
    detector.observeProgramStatus({ state: 'idle' });
    expect(detector.programStatusActive()).toBe(true);
    detector.reset();
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'idle' });
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenLastCalledWith('program-status');
    detector.dispose();
  });

  it('lets a busy report during an untrusted startup engage authority and its terminal edge', () => {
    for (const busy of [{ state: 'working' }, { state: 'blocked', kind: 'question' }] as const) {
      const detector = new IdleDetector({ ...makeCli(), programStatusStartupIdleUntrusted: true });
      const cb = vi.fn();
      detector.onIdle(cb);
      detector.observeProgramStatus(busy);
      expect(detector.programStatusActive()).toBe(true);
      detector.feed('prompt ❯');
      vi.advanceTimersByTime(10_000);
      expect(cb).not.toHaveBeenCalled();
      detector.observeProgramStatus({ state: 'idle' });
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith('program-status');
      detector.dispose();
    }
  });

  it('still trusts the first terminal report from adapters that do not opt out', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle' });
    expect(detector.programStatusActive()).toBe(true);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('drops authority on a root clear and lets the screen path resume', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'working' });
    detector.feed('prompt ❯');
    detector.observeProgramStatus({ state: 'clear' });
    expect(detector.programStatusActive()).toBe(false);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('screen');
    detector.dispose();
  });

  it('forgets a stale idle on submit and falls back only if no report returns', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle' });
    expect(cb).toHaveBeenCalledTimes(1);

    detector.reset();
    detector.feed('prompt ❯');
    vi.advanceTimersByTime(PROGRAM_STATUS_FALLBACK_MS - 1);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(detector.programStatusActive()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(detector.programStatusActive()).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenNthCalledWith(2, 'screen');
    detector.dispose();
  });

  it('does not fall back while a fresh working report is held', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle' });
    detector.reset();
    detector.observeProgramStatus({ state: 'working' });
    detector.feed('long think ❯');
    vi.advanceTimersByTime(PROGRAM_STATUS_FALLBACK_MS + 10_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(detector.programStatusActive()).toBe(true);
    detector.dispose();
  });

  it('republishes a terminal snapshot at the SessionStart boundary', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle' });
    detector.resetReadyEvidence();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenNthCalledWith(2, 'program-status');

    const working = new IdleDetector(makeCli());
    const workingCb = vi.fn();
    working.onIdle(workingCb);
    working.observeProgramStatus({ state: 'working' });
    working.resetReadyEvidence();
    expect(workingCb).not.toHaveBeenCalled();
    working.dispose();
    detector.dispose();
  });

  it('re-publishes a terminal snapshot for a fallback still waiting after the boundary edge was dropped', () => {
    // #2178: OSC reports idle before the SessionStart signal; the boundary
    // republishes it while the worker's ready gate still holds, so the worker
    // drops that edge and its post-hook fallback has to produce another one.
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'idle' });
    detector.resetReadyEvidence();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(detector.seedReadyEvidence()).toBe(true);
    expect(cb).toHaveBeenCalledTimes(3);
    expect(cb).toHaveBeenLastCalledWith('program-status');

    // A child still working is not a prompt, however quiet the screen.
    const busy = new IdleDetector(makeCli());
    const busyCb = vi.fn();
    busy.onIdle(busyCb);
    busy.observeProgramStatus({ state: 'idle' });
    busy.observeProgramStatus({ id: 'tool', state: 'working' });
    busyCb.mockClear();
    expect(busy.seedReadyEvidence()).toBe(false);
    expect(busyCb).not.toHaveBeenCalled();
    busy.dispose();
    detector.dispose();
  });

  it('preserves active working and blocked records across reset and does not arm fallback', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);
    detector.observeProgramStatus({ state: 'working', msg: 'thinking' });
    detector.observeProgramStatus({ state: 'blocked', id: 'perm', kind: 'permission', msg: 'allow' });

    // reset() (e.g. from type-ahead submit cycle) must keep working & blocked records
    detector.reset();
    expect(detector.programStatusActive()).toBe(true);
    expect(detector.programStatusBlock()).toEqual({ kind: 'permission', msg: 'allow' });

    // Advancing past fallback window must NOT exit authority or allow screen prompt to trigger idle
    vi.advanceTimersByTime(PROGRAM_STATUS_FALLBACK_MS + 5_000);
    expect(detector.programStatusActive()).toBe(true);
    detector.feed('❯');
    vi.advanceTimersByTime(2_000);
    expect(cb).not.toHaveBeenCalled();

    // Now resolve blocked child and root
    detector.observeProgramStatus({ state: 'done', id: 'perm' });
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('evicts terminal children first on record cap so active child is not prematurely dropped', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);

    // Active busy child created early
    detector.observeProgramStatus({ state: 'working', id: 'long-worker' });

    // Push 70 completed terminal children (over 64 cap)
    for (let i = 0; i < 70; i++) {
      detector.observeProgramStatus({ state: 'done', id: `child-${i}` });
    }

    // Root reports done: since long-worker was NOT evicted, overall status is still working
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).not.toHaveBeenCalled();

    // Finally long-worker completes -> now idle fires
    detector.observeProgramStatus({ state: 'done', id: 'long-worker' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('retains sticky busy evidence when all records are busy so later terminal root does not prematurely idle', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);

    // Push 70 active busy children with no terminal records (all working, exceeds 64 cap).
    // The oldest busy children (e.g. busy-0..busy-5) get evicted, but are tracked in evictedBusyIds.
    for (let i = 0; i < 70; i++) {
      detector.observeProgramStatus({ state: 'working', id: `busy-${i}` });
    }

    // Now all remaining 64 children in the map finish
    for (let i = 6; i < 70; i++) {
      detector.observeProgramStatus({ state: 'done', id: `busy-${i}` });
    }

    // Root reports done: session must NOT become idle because evicted busy children (busy-0..5) are still working!
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).not.toHaveBeenCalled();

    // Settle all evicted busy children except the last one
    for (let i = 0; i < 5; i++) {
      detector.observeProgramStatus({ state: 'done', id: `busy-${i}` });
      expect(cb).not.toHaveBeenCalled();
    }

    // Finally the last evicted child finishes -> now idle fires!
    detector.observeProgramStatus({ state: 'done', id: 'busy-5' });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('caps evictedBusyIds at 256 using FIFO eviction to prevent unbounded growth', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);

    // Push 350 active busy children (exceeds 64 record cap + 256 sticky busy cap)
    for (let i = 0; i < 350; i++) {
      detector.observeProgramStatus({ state: 'working', id: `busy-${i}` });
    }

    // Records 0..285 got evicted. Due to 256 cap, the oldest (0..29) were dropped from evictedBusyIds.
    // The remaining sticky evicted set contains the newest 256 evicted ids (30..285),
    // and records 286..349 (64 items) remain in active records map.
    // Finish all records in the active map:
    for (let i = 286; i < 350; i++) {
      detector.observeProgramStatus({ state: 'done', id: `busy-${i}` });
    }
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).not.toHaveBeenCalled();

    // Settle all retained sticky evicted items (30..285)
    for (let i = 30; i < 286; i++) {
      detector.observeProgramStatus({ state: 'done', id: `busy-${i}` });
    }

    // Now all tracked busy items are settled -> idle fires (dropped rogue items 0..29 did not permanently lock the session)!
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });

  it('retains authority and does not idle when clear empties visible records but evicted busy children remain', () => {
    const detector = new IdleDetector(makeCli());
    const cb = vi.fn();
    detector.onIdle(cb);

    // Push 70 working items: 6 are evicted into evictedBusyIds, 64 are in programStatusRecords.
    for (let i = 0; i < 70; i++) {
      detector.observeProgramStatus({ state: 'working', id: `child-${i}` });
    }

    // Clear all 64 items in programStatusRecords (child-6..child-69).
    for (let i = 6; i < 70; i++) {
      detector.observeProgramStatus({ state: 'clear', id: `child-${i}` });
    }

    // programStatusRecords is now empty (size === 0), but evictedBusyIds has child-0..child-5.
    // A root done should NOT trigger idle because evicted busy children are still running!
    detector.observeProgramStatus({ state: 'done' });
    expect(cb).not.toHaveBeenCalled();

    // Finish the remaining evicted items:
    for (let i = 0; i < 6; i++) {
      detector.observeProgramStatus({ state: 'done', id: `child-${i}` });
    }

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('program-status');
    detector.dispose();
  });
});

