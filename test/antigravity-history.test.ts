import { describe, it, expect } from 'vitest';

import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';

describe('antigravity adapter — high-level invariants', () => {
  it('id property is stable', () => {
    const a = createAntigravityAdapter('/usr/local/bin/agy');
    expect(a.id).toBe('antigravity');
  });

  it('declares altScreen so xterm renderer uses its TUI snapshot path', () => {
    const a = createAntigravityAdapter('/usr/local/bin/agy');
    expect(a.altScreen).toBe(true);
  });

  it('requires the input footer before quiescence can indicate readiness', () => {
    const a = createAntigravityAdapter('/usr/local/bin/agy');
    expect(a.readyPattern?.test('? for shortcuts')).toBe(true);
    expect(a.readyPattern?.test('esc to cancel')).toBe(false);
    expect(a.completionPattern).toBeUndefined();
  });

  it('exposes systemHints (BOTMUX_SHELL_HINTS) for /botmux-* skill routing', () => {
    const a = createAntigravityAdapter('/usr/local/bin/agy');
    // BOTMUX_SHELL_HINTS is a non-empty array of routing hint lines.
    expect(Array.isArray(a.systemHints)).toBe(true);
    expect(a.systemHints!.length).toBeGreaterThan(0);
  });
});
