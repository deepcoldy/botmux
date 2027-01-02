import { describe, expect, it } from 'vitest';
import { hasBackgroundActivity } from '../src/core/background-activity.js';
import type { DaemonSession } from '../src/core/types.js';

function ds(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return { session: { sessionId: 's' }, ...overrides } as DaemonSession;
}

describe('hasBackgroundActivity', () => {
  it('is false with no count and no frame hold flag', () => {
    expect(hasBackgroundActivity(ds())).toBe(false);
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: 0 }))).toBe(false);
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: undefined, lastScreenCotHoldForBackground: false }))).toBe(false);
  });

  it('is true for a positive numeric background task count', () => {
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: 1 }))).toBe(true);
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: 3, lastScreenCotHoldForBackground: false }))).toBe(true);
  });

  it('is true for the zero-count cotHold channel (bounded Monitor / suppressed wake)', () => {
    expect(hasBackgroundActivity(ds({ lastScreenCotHoldForBackground: true }))).toBe(true);
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: undefined, lastScreenCotHoldForBackground: true }))).toBe(true);
  });

  it('ignores non-positive or malformed counts alongside a cleared hold flag', () => {
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: -1 }))).toBe(false);
    expect(hasBackgroundActivity(ds({ backgroundTaskCount: 0, lastScreenCotHoldForBackground: false }))).toBe(false);
  });
});
