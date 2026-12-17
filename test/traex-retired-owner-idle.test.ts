import { describe, expect, it } from 'vitest';
import { TraexRetiredOwnerIdleGate } from '../src/core/traex-retired-owner-idle.js';

describe('retired TraeX Auto owner completion evidence', () => {
  it('requires completion after retirement and does not reuse another owner or generation', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.noteCompleted(1);
    gate.retire('first', 1);
    expect(gate.canRelease('first', 1)).toBe(false);
    gate.noteCompleted(2);
    expect(gate.canRelease('first', 1)).toBe(false);
    gate.noteCompleted(1);
    expect(gate.canRelease('first', 1)).toBe(true);
    expect(gate.canRelease('second', 1)).toBe(false);
    expect(gate.canRelease('first', 2)).toBe(false);
    gate.retire('second', 1);
    expect(gate.canRelease('second', 1)).toBe(false);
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

  it('requires a post-retirement root terminal and aggregate idle, including child-last completion', () => {
    const gate = new TraexRetiredOwnerIdleGate();
    gate.noteRootCompleted(1);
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
