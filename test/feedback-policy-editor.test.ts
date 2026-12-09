import { describe, expect, it } from 'vitest';
import {
  addReviewersFromInput, applyOncallFeedbackPreset, buildFeedbackPolicyPayload, makeReasonKey,
  ONCALL_FEEDBACK_PRESET_REASONS, parseFeedbackDraft, validateReviewerToken,
} from '../src/dashboard/web/feedback-policy-editor.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';

describe('final answer feedback drafts', () => {
  it('can start from an absent policy and saves a simple disabled layer', () => {
    expect(parseFeedbackDraft(null)).toMatchObject({
      enabled: false, audience: 'requester', reviewers: [], reasons: [], commentEnabled: true, commentRequired: false,
    });
    expect(buildFeedbackPolicyPayload(parseFeedbackDraft(undefined))).toEqual({ ok: true, payload: { enabled: false } });
  });

  it('keeps advanced fields and clears reviewer IDs for non-reviewer audiences', () => {
    const buttons = [
      { key: 'useful', label: 'Useful', semantic: 'positive', style: 'primary' },
      { key: 'needs_work', label: 'Needs work', semantic: 'negative', style: 'danger' },
    ];
    const stored = {
      enabled: true, audience: 'reviewers', reviewers: ['a@example.com'], buttonAlign: 'right',
      visibleSemantics: ['positive', 'negative'], buttons, allowReselect: true,
      negativeFollowup: { reasons: [{ key: 'specific', label: 'A previously saved label over 24' }],
        comment: { enabled: true, required: true, placeholder: 'Please describe the issue', maxLength: 400 } },
    };
    const draft = parseFeedbackDraft(stored);
    const result = buildFeedbackPolicyPayload({ ...draft, audience: 'everyone', commentEnabled: false });
    const expected = {
      ...stored, audience: 'everyone', reviewers: [],
      negativeFollowup: { ...stored.negativeFollowup, comment: { ...stored.negativeFollowup.comment, enabled: false, required: false } },
    };
    expect(result).toEqual({ ok: true, payload: expected });
    expect(normalizeFeedbackPolicy(expected)).toEqual(expected);
    expect(draft.reviewers).toEqual(['a@example.com']);
    expect(draft.commentRequired).toBe(true);
    expect(buildFeedbackPolicyPayload({ ...draft, audience: 'requester' })).toMatchObject({ payload: { reviewers: [] } });
  });

  it('requires at least one reviewer when an enabled form targets reviewers', () => {
    const draft = parseFeedbackDraft({ enabled: true, audience: 'reviewers' });
    expect(buildFeedbackPolicyPayload(draft)).toMatchObject({ ok: false });
    expect(buildFeedbackPolicyPayload({ ...draft, reviewers: ['ou_a'] })).toMatchObject({
      ok: true, payload: { audience: 'reviewers', reviewers: ['ou_a'] },
    });
  });

  it('enables the Oncall template with all four reasons and optional comments', () => {
    const draft = parseFeedbackDraft({ negativeFollowup: { comment: { enabled: false, required: true } } });
    expect(applyOncallFeedbackPreset(draft)).toMatchObject({
      enabled: true, audience: 'reviewers', reasons: ONCALL_FEEDBACK_PRESET_REASONS,
      commentEnabled: true, commentRequired: false,
    });
    expect(draft.reasons).toEqual([]);
  });

  it('preserves audience and custom reason labels in a preset merge and stops at six', () => {
    const reasons = [
      { key: 'wrong_cause', label: 'Existing label' },
      { key: 'one', label: 'One' }, { key: 'two', label: 'Two' }, { key: 'three', label: 'Three' },
    ];
    for (const audience of ['everyone', 'reviewers']) {
      const draft = parseFeedbackDraft({ audience, negativeFollowup: { reasons } });
      const preset = applyOncallFeedbackPreset(draft);
      expect(preset.audience).toBe(audience);
      expect(preset.reasons).toEqual([...reasons, ...ONCALL_FEEDBACK_PRESET_REASONS.slice(1, 3)]);
      expect(applyOncallFeedbackPreset(preset)).toEqual(preset);
    }
  });

  it('parses batch reviewer input, deduplicates and reports invalid tokens', () => {
    expect(addReviewersFromInput(['a@example.com'], 'a@example.com, b@example.com;ou_one on_two\ninvalid ou_ bad@host')).toEqual({
      reviewers: ['a@example.com', 'b@example.com', 'ou_one', 'on_two'],
      invalid: ['invalid', 'ou_', 'bad@host'], limitExceeded: false,
    });
    expect(validateReviewerToken('  on_identity  ')).toBe(true);
    expect(validateReviewerToken('ou_more than one')).toBe(false);
  });

  it('preserves punctuation in native WeCom IDs and splits them on whitespace', () => {
    expect(addReviewersFromInput([], 'native,withcomma native;withsemicolon\nthird_id', 'wecom')).toEqual({
      reviewers: ['native,withcomma', 'native;withsemicolon', 'third_id'], invalid: [], limitExceeded: false,
    });
  });

  it('caps the allowlist at 50 unique entries', () => {
    const existing = Array.from({ length: 49 }, (_, index) => `ou_${index}`);
    expect(addReviewersFromInput(existing, 'ou_0 on_first on_second')).toEqual({
      reviewers: [...existing, 'on_first'], invalid: [], limitExceeded: true,
    });
  });

  it('makes stable non-conflicting keys for English and Chinese reasons', () => {
    const keys = new Set(['runbook-is-stale', 'runbook-is-stale_2', 'reason_1']);
    expect(makeReasonKey(' Runbook is stale! ', keys)).toBe('runbook-is-stale_3');
    expect(makeReasonKey('缺少文档', keys)).toBe('reason_2');
    expect(makeReasonKey('SLO changed', keys)).toBe('slo-changed');
  });
});
