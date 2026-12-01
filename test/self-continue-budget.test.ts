import { describe, expect, it } from 'vitest';
import {
  admitSelfContinue,
  normalizeSelfContinueKey,
  resolveSelfContinueThreadRoot,
  SELF_CONTINUE_MAX_PER_WINDOW,
  SELF_CONTINUE_WINDOW_MS,
} from '../src/core/self-continue-budget.js';

describe('self-continue budget', () => {
  it('opens a window on the first call', () => {
    const t0 = 1_000_000;
    expect(admitSelfContinue(undefined, t0)).toEqual({
      ok: true,
      budget: { windowStartedAt: t0, count: 1 },
    });
  });

  it(`admits exactly ${SELF_CONTINUE_MAX_PER_WINDOW} calls per window, then refuses`, () => {
    const t0 = 5_000_000;
    let budget = admitSelfContinue(undefined, t0);
    expect(budget.ok).toBe(true);
    if (!budget.ok) throw new Error('unreachable');
    for (let i = 1; i < SELF_CONTINUE_MAX_PER_WINDOW; i += 1) {
      const next = admitSelfContinue(budget.budget, t0 + i * 1_000);
      expect(next.ok).toBe(true);
      if (!next.ok) throw new Error('unreachable');
      budget = next;
    }
    expect(budget.ok && budget.budget.count).toBe(SELF_CONTINUE_MAX_PER_WINDOW);
    const refused = admitSelfContinue(
      budget.ok ? budget.budget : undefined,
      t0 + 2_000,
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('unreachable');
    // 窗口起点 + 窗口长度 = 可再试时刻
    expect(refused.retryAfterMs).toBe(t0 + SELF_CONTINUE_WINDOW_MS - (t0 + 2_000));
  });

  it('resets the window once it has elapsed', () => {
    const t0 = 9_000_000;
    const full = { windowStartedAt: t0, count: SELF_CONTINUE_MAX_PER_WINDOW };
    const later = t0 + SELF_CONTINUE_WINDOW_MS;
    expect(admitSelfContinue(full, later)).toEqual({
      ok: true,
      budget: { windowStartedAt: later, count: 1 },
    });
    // 差 1ms 仍在上一个窗口内
    expect(admitSelfContinue(full, later - 1).ok).toBe(false);
  });

  it('treats a corrupted counter as a fresh window instead of locking the session out', () => {
    expect(admitSelfContinue({ windowStartedAt: 1, count: -3 }, 2)).toEqual({
      ok: true,
      budget: { windowStartedAt: 2, count: 1 },
    });
  });
});

describe('self-continue idempotency key', () => {
  it('accepts safe keys verbatim', () => {
    expect(normalizeSelfContinueKey('release-27:continue')).toBe('release-27:continue');
    expect(normalizeSelfContinueKey('  abc123  ')).toBe('abc123');
  });

  it('rejects empty, over-long, and unsafe keys', () => {
    expect(normalizeSelfContinueKey('')).toBeUndefined();
    expect(normalizeSelfContinueKey('has space')).toBeUndefined();
    expect(normalizeSelfContinueKey('x'.repeat(97))).toBeUndefined();
    expect(normalizeSelfContinueKey(undefined)).toBeUndefined();
    expect(normalizeSelfContinueKey(42)).toBeUndefined();
  });
});

describe('self-continue thread root resolution', () => {
  it('uses a valid om_ root only for thread-scope sessions', () => {
    expect(resolveSelfContinueThreadRoot('thread', 'om_topic_27_root')).toBe('om_topic_27_root');
    expect(resolveSelfContinueThreadRoot('thread', '  om_topic_27_root  ')).toBe('om_topic_27_root');
  });

  it('does not pass the oc_ chatId (rootMessageId===chatId invariant) as thread root for chat/p2p scope', () => {
    // chat-scope group and p2p rows store rootMessageId equal to the oc_ chat id.
    expect(resolveSelfContinueThreadRoot('chat', 'oc_group_001')).toBeUndefined();
    expect(resolveSelfContinueThreadRoot('chat', 'oc_p2p_002')).toBeUndefined();
  });

  it('rejects malformed roots and missing input', () => {
    expect(resolveSelfContinueThreadRoot('thread', 'oc_group_001')).toBeUndefined();
    expect(resolveSelfContinueThreadRoot('thread', 'not-an-om-id')).toBeUndefined();
    expect(resolveSelfContinueThreadRoot('thread', 'om_' + 'x'.repeat(129))).toBeUndefined();
    expect(resolveSelfContinueThreadRoot('thread', undefined)).toBeUndefined();
    expect(resolveSelfContinueThreadRoot('thread', 42)).toBeUndefined();
    expect(resolveSelfContinueThreadRoot(undefined, 'om_topic_27_root')).toBeUndefined();
  });
});
