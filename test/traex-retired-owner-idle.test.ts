import { describe, expect, it } from 'vitest';
import { TraexRetiredOwnerIdleGate } from '../src/core/traex-retired-owner-idle.js';

describe('retired TraeX Auto owner completion evidence', () => {
  it('adopts pre-retirement completion only for the same generation and owner cycle', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.noteCompleted(1);
    gate.retire('first', 1);
    expect(gate.canRelease('first', 1)).toBe(true);
    expect(gate.canRelease('second', 1)).toBe(false);
    expect(gate.canRelease('first', 2)).toBe(false);

    gate.retire('second', 1);
    expect(gate.canRelease('second', 1)).toBe(false);
    gate.noteCompleted(1);
    expect(gate.canRelease('second', 1)).toBe(true);
    expect(gate.canRelease('first', 1)).toBe(false);

    gate.noteCompleted(2);
    expect(gate.canRelease('second', 1)).toBe(false);
    gate.retire('next', 2);
    expect(gate.canRelease('next', 2)).toBe(true);
  });

  it('excludes predecessor transcript and root OSC completion from a new owner cycle', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.beginOwner({ turnId: 'current', generation: 1, nativeSequence: 7, nativeTurnOpen: true });
    gate.noteCompleted(1, 7);
    gate.noteRootCompleted(1);
    gate.noteAggregateIdle(1);
    gate.retire('current', 1);
    expect(gate.canRelease('current', 1)).toBe(false);

    gate.noteCompleted(1, 8);
    expect(gate.canRelease('current', 1)).toBe(true);
  });

  it('allows aggregate OSC completion after a transcript-proven new native start', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.beginOwner({ turnId: 'current', generation: 1, nativeSequence: 3, nativeTurnOpen: true });
    gate.noteNativeStarted(1);
    gate.noteRootCompleted(1);
    gate.noteAggregateIdle(1);
    gate.retire('current', 1);
    expect(gate.canRelease('current', 1)).toBe(true);
  });

  it('carries early completion through consecutive concrete owners', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.beginOwner({ turnId: 'A', generation: 1, nativeSequence: 0, nativeTurnOpen: false });
    gate.noteCompleted(1, 1);
    gate.retire('A', 1);
    expect(gate.canRelease('A', 1)).toBe(true);

    gate.beginOwner({ turnId: 'B', generation: 1, nativeSequence: 1, nativeTurnOpen: false });
    gate.noteCompleted(1, 2);
    gate.retire('B', 1);
    expect(gate.canRelease('B', 1)).toBe(true);
    expect(gate.canRelease('A', 1)).toBe(false);
  });

  it('keeps duplicate retirement idempotent and invalidates proof on a new native cycle', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.retire('first', 1);
    gate.noteCompleted(1);
    gate.retire('first', 1);
    expect(gate.canRelease('first', 1)).toBe(true);
    gate.invalidate(2);
    expect(gate.canRelease('first', 1)).toBe(true);
    gate.invalidate(1);
    expect(gate.canRelease('first', 1)).toBe(false);
    gate.noteCompleted(1);
    expect(gate.canRelease('first', 1)).toBe(true);
  });

  it('retains early root and aggregate completion through retirement without another event', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.noteRootCompleted(1);
    gate.noteAggregateIdle(1);
    gate.retire('first', 1);
    for (let retry = 0; retry < 8; retry++) {
      expect(gate.canRelease('first', 1)).toBe(true);
    }
    gate.invalidate(1);
    expect(gate.canRelease('first', 1)).toBe(false);
  });

  it('requires root terminal and aggregate idle, including child-last completion', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.retire('first', 1);
    gate.noteAggregateIdle(1);
    expect(gate.canRelease('first', 1)).toBe(false);
    gate.noteRootCompleted(1);
    gate.holdForChild(1);
    expect(gate.canRelease('first', 1)).toBe(false);
    gate.noteAggregateIdle(1);
    expect(gate.canRelease('first', 1)).toBe(true);
    gate.invalidate(1);
    gate.noteAggregateIdle(1);
    expect(gate.canRelease('first', 1)).toBe(false);
  });
});
