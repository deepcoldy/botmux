import { describe, expect, it } from 'bun:test';
import {
  applyMicroFeedbackToState,
  evaluateAttentionBudget,
  isInQuietHours,
  recordNudgeDelivered,
  setTrustLevelWithAudit,
} from '../src/budget.js';
import { defaultBudgetPolicy } from '../src/config.js';
import { buildDigestPreview } from '../src/digest.js';
import type { OpenLoopRecord, PersistedState } from '../src/types.js';

function makeState(overrides: Partial<PersistedState> = {}): PersistedState {
  return {
    schemaVersion: 1,
    trustLevel: 'L0',
    budgetDay: '2026-12-19',
    nudgesUsedToday: 0,
    consecutiveNoisy: 0,
    deferredCount: 0,
    observations: { eventsIngested: 0, eventsDeduplicated: 0, droppedReported: 0 },
    traces: {},
    wikiStatus: {},
    processedFeedbackKeys: [],
    auditLog: [],
    ...overrides,
  };
}

function makeLoop(id: string, overrides: Partial<OpenLoopRecord> = {}): OpenLoopRecord {
  return {
    schemaVersion: 1,
    loopId: id,
    kind: 'question',
    title: `Loop ${id}`,
    entities: ['payment-service'],
    status: 'watching',
    openedAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-19T02:00:00.000Z',
    hypothesis: 'Needs confirmation',
    evidenceRefs: ['trace:t-1'],
    ...overrides,
  };
}

describe('attention budget and digest card builder', () => {
  it('defaults to L0 shadow mode and blocks outbound delivery', () => {
    const policy = defaultBudgetPolicy();
    const state = makeState({ trustLevel: 'L0' });
    // 2026-12-19T06:00:00Z = 14:00 Asia/Shanghai (daytime).
    const now = new Date('2026-12-19T06:00:00.000Z');
    const decision = evaluateAttentionBudget(state, policy, now);
    expect(decision.allowed).toBe(false);
    expect(decision.delivery).toBe('shadow');
    expect(decision.countsAgainstQuota).toBe(false);
  });

  it('respects Asia/Shanghai and UTC quiet hours', () => {
    const policy = { ...defaultBudgetPolicy(), trustLevel: 'L1' as const, quietHoursStart: 22, quietHoursEnd: 9, timezone: 'Asia/Shanghai' };
    // 15:00 UTC = 23:00 Asia/Shanghai -> quiet.
    expect(isInQuietHours(policy, new Date('2026-12-19T15:00:00.000Z'))).toBe(true);
    // 02:00 UTC = 10:00 Asia/Shanghai -> active.
    expect(isInQuietHours(policy, new Date('2026-12-19T02:00:00.000Z'))).toBe(false);

    const utcPolicy = { ...policy, timezone: 'UTC' };
    expect(isInQuietHours(utcPolicy, new Date('2026-12-19T15:00:00.000Z'))).toBe(false);
    expect(isInQuietHours(utcPolicy, new Date('2026-12-19T23:00:00.000Z'))).toBe(true);
  });

  it('enforces daily quota and cooldown, resetting on next local day', () => {
    const policy = { ...defaultBudgetPolicy(), dailyNudgeCap: 2, cooldownMinutes: 120, timezone: 'Asia/Shanghai' };
    const state = makeState({ trustLevel: 'L2', budgetDay: '2026-12-19' });
    const t1 = new Date('2026-12-19T02:00:00.000Z'); // 10:00 CST

    expect(evaluateAttentionBudget(state, policy, t1).allowed).toBe(true);
    recordNudgeDelivered(state, policy, t1);

    // 30 min later -> cooldown active.
    const t2 = new Date('2026-12-19T02:30:00.000Z');
    const cd = evaluateAttentionBudget(state, policy, t2);
    expect(cd.allowed).toBe(false);
    expect(cd.reason).toBe('cooldown_active');

    // 125 min later -> second nudge allowed.
    const t3 = new Date('2026-12-19T04:05:00.000Z');
    expect(evaluateAttentionBudget(state, policy, t3).allowed).toBe(true);
    recordNudgeDelivered(state, policy, t3);

    // 3 hours later -> daily cap reached.
    const t4 = new Date('2026-12-19T07:05:00.000Z');
    const cap = evaluateAttentionBudget(state, policy, t4);
    expect(cap.allowed).toBe(false);
    expect(cap.reason).toBe('daily_quota_exhausted');

    // Next day 10:00 CST -> allowed again.
    const t5 = new Date('2026-12-20T02:00:00.000Z');
    expect(evaluateAttentionBudget(state, policy, t5).allowed).toBe(true);
  });

  it('auto-downgrades to L0 after 3 consecutive dismissed_noisy verdicts and records audit reason', () => {
    const policy = defaultBudgetPolicy();
    const state = makeState({ trustLevel: 'L2' });
    const l1 = makeLoop('l1');
    const l2 = makeLoop('l2');
    const l3 = makeLoop('l3');

    const r1 = applyMicroFeedbackToState({ state, policy, loop: l1, verdict: 'dismissed_noisy' });
    expect(r1.downgraded).toBe(false);
    expect(state.consecutiveNoisy).toBe(1);
    expect(state.trustLevel).toBe('L2');

    // Snoozed does NOT reset consecutiveNoisy.
    applyMicroFeedbackToState({ state, policy, loop: makeLoop('s1'), verdict: 'snoozed', snoozeMinutes: 60 });
    expect(state.consecutiveNoisy).toBe(1);

    const r2 = applyMicroFeedbackToState({ state, policy, loop: l2, verdict: 'dismissed_noisy' });
    expect(r2.downgraded).toBe(false);
    expect(state.consecutiveNoisy).toBe(2);

    const r3 = applyMicroFeedbackToState({ state, policy, loop: l3, verdict: 'dismissed_noisy' });
    expect(r3.downgraded).toBe(true);
    expect(state.trustLevel).toBe('L0');
    expect(state.consecutiveNoisy).toBe(3);
    expect(l3.status).toBe('dismissed');
    expect(state.auditLog.some((e) => e.event === 'auto_downgrade' && e.from === 'L2' && e.to === 'L0')).toBe(true);

    // Raising trust level resets consecutiveNoisy.
    const raised = setTrustLevelWithAudit(state, 'L1');
    expect(raised.resetNoisy).toBe(true);
    expect(state.consecutiveNoisy).toBe(0);
  });

  it('resets consecutiveNoisy on accepted or corrected verdict', () => {
    const policy = defaultBudgetPolicy();
    const state = makeState({ trustLevel: 'L2', consecutiveNoisy: 2 });
    const loop = makeLoop('acc');
    applyMicroFeedbackToState({ state, policy, loop, verdict: 'accepted' });
    expect(state.consecutiveNoisy).toBe(0);
    expect(loop.status).toBe('resolved');
  });

  it('caps digest card at 3 high-priority loops, skips snoozed, and embeds all 4 micro_feedback actions', () => {
    const policy = defaultBudgetPolicy();
    const state = makeState({ trustLevel: 'L1' });
    const now = new Date('2026-12-19T06:00:00.000Z');
    const loops: OpenLoopRecord[] = [
      makeLoop('low', { kind: 'opportunity' }),
      makeLoop('esc', { status: 'escalated', kind: 'watch' }),
      makeLoop('contra', { kind: 'contradiction' }),
      makeLoop('overdue', { kind: 'commitment', dueAt: '2026-12-18T00:00:00.000Z' }),
      makeLoop('snoozed', { status: 'escalated', snoozedUntil: '2026-12-20T00:00:00.000Z' }),
    ];

    const preview = buildDigestPreview({ state, policy, loops, now });
    expect(preview.allowed).toBe(true);
    expect(preview.delivery).toBe('digest');
    expect(preview.items.map((l) => l.loopId)).toEqual(['overdue', 'esc', 'contra']);
    expect(preview.cardJson).not.toBeNull();

    const serialized = JSON.stringify(preview.cardJson);
    expect(serialized).toContain('botmux.micro_feedback.accepted');
    expect(serialized).toContain('botmux.micro_feedback.snoozed');
    expect(serialized).toContain('botmux.micro_feedback.dismissed_noisy');
    expect(serialized).toContain('botmux.micro_feedback.corrected');
    expect(serialized).toContain('"targetId":"overdue"');
    expect(serialized).not.toContain('"targetId":"snoozed"');
  });
});
