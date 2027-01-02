import { describe, expect, it } from 'vitest';
import {
  materializeFeedbackReviewers,
  normalizeFeedbackPolicy,
} from '../src/services/feedback-policy.js';

describe('feedback policy', () => {
  it('normalizes enabled policy with product defaults', () => {
    expect(normalizeFeedbackPolicy({ enabled: true })).toEqual({
      enabled: true,
      audience: 'requester',
      reviewers: [],
      allowReselect: false,
      visibleSemantics: ['positive', 'progress', 'negative'],
      buttons: [
        { key: 'conclusive_usable', label: '结论可用', semantic: 'positive', style: 'primary' },
        { key: 'effective_progress', label: '有效推进', semantic: 'progress', style: 'default' },
        { key: 'incorrect', label: '结论有误', semantic: 'negative', style: 'danger' },
      ],
      negativeFollowup: {
        reasons: [],
        comment: { enabled: true, required: false, placeholder: '可以补充哪里需要改进', maxLength: 1000 },
      },
    });
  });

  it('defaults re-selection off and enables it only explicitly', () => {
    expect(normalizeFeedbackPolicy({ enabled: true }).allowReselect).toBe(false);
    expect(normalizeFeedbackPolicy({ enabled: true, allowReselect: true }).allowReselect).toBe(true);
  });

  it('preserves valid custom buttons and negative follow-up', () => {
    expect(normalizeFeedbackPolicy({
      enabled: true,
      buttons: [
        { key: 'yes', label: '解决了', semantic: 'positive' },
        { key: 'partial', label: '有进展', semantic: 'progress' },
        { key: 'no', label: '没解决', semantic: 'negative', style: 'danger' },
      ],
      negativeFollowup: {
        reasons: [{ key: 'missing_context', label: '缺少关键信息' }],
        comment: { enabled: true, required: true, placeholder: '请说明', maxLength: 1200 },
      },
    })).toMatchObject({
      buttons: [
        { key: 'yes', label: '解决了', semantic: 'positive', style: 'primary' },
        { key: 'partial', label: '有进展', semantic: 'progress', style: 'default' },
        { key: 'no', label: '没解决', semantic: 'negative', style: 'danger' },
      ],
      negativeFollowup: {
        reasons: [{ key: 'missing_context', label: '缺少关键信息' }],
        comment: { enabled: true, required: true, placeholder: '请说明', maxLength: 1200 },
      },
    });
  });

  it('migrates legacy sentiment input but emits only semantic', () => {
    const policy = normalizeFeedbackPolicy({
      enabled: true,
      visibleSemantics: ['positive', 'negative'],
      buttons: [
        { key: 'yes', label: '有帮助', sentiment: 'positive' },
        { key: 'no', label: '没帮助', sentiment: 'negative' },
      ],
    });
    expect(policy.buttons).toEqual([
      { key: 'yes', label: '有帮助', semantic: 'positive', style: 'primary' },
      { key: 'no', label: '没帮助', semantic: 'negative', style: 'default' },
    ]);
    expect(policy.buttons.every(button => !('sentiment' in button))).toBe(true);
  });

  it('allows a semantic to be omitted only when visibleSemantics explicitly hides it', () => {
    expect(() => normalizeFeedbackPolicy({
      enabled: true,
      buttons: [
        { key: 'yes', label: '好', semantic: 'positive' },
        { key: 'no', label: '差', semantic: 'negative' },
      ],
    })).toThrow(/progress/);

    expect(normalizeFeedbackPolicy({
      enabled: true,
      visibleSemantics: ['positive', 'negative'],
      buttons: [
        { key: 'yes', label: '好', semantic: 'positive' },
        { key: 'no', label: '差', semantic: 'negative' },
      ],
    }).visibleSemantics).toEqual(['positive', 'negative']);
  });

  it.each([
    [{ enabled: true, audience: 'all' }, /audience/],
    [{ enabled: true, buttons: [{ key: 'yes', label: '好', semantic: 'positive' }, { key: 'maybe', label: '中', semantic: 'progress' }, { key: 'no', label: '差', semantic: 'unknown' }] }, /semantic/],
    [{ enabled: true, visibleSemantics: ['positive', 'unknown'] }, /visibleSemantics/],
    [{ enabled: true, buttons: [{ key: 'Bad Key', label: '好', semantic: 'positive' }, { key: 'maybe', label: '中', semantic: 'progress' }, { key: 'no', label: '差', semantic: 'negative' }] }, /key/],
    [{ enabled: true, buttons: [{ key: 'yes', label: '好', semantic: 'positive' }] }, /2.*4/],
    [{ enabled: true, buttons: [{ key: 'yes', label: '好', semantic: 'positive' }, { key: 'yes', label: '中', semantic: 'progress' }, { key: 'no', label: '差', semantic: 'negative' }] }, /unique/],
    [{ enabled: true, buttons: [{ key: 'maybe', label: '中', semantic: 'progress' }, { key: 'no', label: '差', semantic: 'negative' }] }, /positive/],
    [{ enabled: true, negativeFollowup: { comment: { maxLength: 2001 } } }, /2000/],
  ])('rejects invalid policy %#', (input, error) => {
    expect(() => normalizeFeedbackPolicy(input)).toThrow(error);
  });

  describe('reviewers audience', () => {
    it('normalizes a reviewers allowlist and emits it verbatim', () => {
      const policy = normalizeFeedbackPolicy({
        enabled: true,
        audience: 'reviewers',
        reviewers: ['ou_alice', 'on_bob'],
      });
      expect(policy.audience).toBe('reviewers');
      expect(policy.reviewers).toEqual(['ou_alice', 'on_bob']);
    });

    it('accepts a full email reviewer entry (resolved to an id at send time)', () => {
      const policy = normalizeFeedbackPolicy({
        enabled: true,
        audience: 'reviewers',
        reviewers: ['alice@example.com', 'on_bob'],
      });
      expect(policy.reviewers).toEqual(['alice@example.com', 'on_bob']);
    });

    it('keeps an empty reviewers allowlist visible but fail-closed at callback time', () => {
      expect(normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers' }).reviewers).toEqual([]);
      expect(normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: [] }).reviewers).toEqual([]);
    });

    it('rejects a reviewers allowlist paired with a non-reviewers audience', () => {
      expect(() => normalizeFeedbackPolicy({ enabled: true, reviewers: ['ou_alice'] })).toThrow(/reviewers/);
      expect(() => normalizeFeedbackPolicy({ enabled: true, audience: 'requester', reviewers: ['ou_alice'] })).toThrow(/reviewers/);
      expect(() => normalizeFeedbackPolicy({ enabled: true, audience: 'everyone', reviewers: ['ou_alice'] })).toThrow(/reviewers/);
    });

    it.each([
      [{ enabled: true, audience: 'reviewers', reviewers: ['alice'] }, /full email/],
      [{ enabled: true, audience: 'reviewers', reviewers: ['13011112222'] }, /full email/],
      [{ enabled: true, audience: 'reviewers', reviewers: [123] }, /must be a string/],
      [{ enabled: true, audience: 'reviewers', reviewers: ['ou_alice', 'ou_alice'] }, /unique/],
      [{ enabled: true, audience: 'reviewers', reviewers: 'ou_alice' }, /must be an array/],
    ])('rejects an unverifiable or malformed reviewers allowlist %#', (input, error) => {
      expect(() => normalizeFeedbackPolicy(input)).toThrow(error);
    });
  });

  describe('everyone audience', () => {
    it('normalizes the everyone audience with no allowlist', () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
      expect(policy.audience).toBe('everyone');
      expect(policy.reviewers).toEqual([]);
    });
  });

  describe('materializeFeedbackReviewers', () => {
    it('resolves email to an id, keeps ou_/on_, and dedupes', async () => {
      const policy = normalizeFeedbackPolicy({
        enabled: true,
        audience: 'reviewers',
        reviewers: ['alice@example.com', 'ou_bob', 'carol@example.com'],
      });
      const result = await materializeFeedbackReviewers(policy, async entries => {
        expect(entries).toEqual(['alice@example.com', 'carol@example.com']);
        return new Map([['alice@example.com', 'ou_bob'], ['carol@example.com', 'ou_carol']]);
      });
      // alice resolves to ou_bob which is already listed → deduped to one.
      expect(result.policy.reviewers).toEqual(['ou_bob', 'ou_carol']);
      expect(result.freshMap.get('alice@example.com')).toBe('ou_bob');
      expect(result.transientFailure).toBe(false);
    });

    it('drops a definitively unresolved email rather than shipping a dead entry', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['ghost@example.com', 'ou_bob'] });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map(),
        entryStatus: new Map([['ghost@example.com', 'definitive' as const]]),
      }));
      expect(result.policy.reviewers).toEqual(['ou_bob']);
      expect(result.transientFailure).toBe(false);
      expect(result.definitiveEntries).toEqual(['ghost@example.com']);
    });

    it('treats a bare Map miss as definitive', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['ghost@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => new Map(), {
        previousResolvedMap: { 'ghost@example.com': 'ou_cached' },
      });
      expect(result.policy.reviewers).toEqual([]);
      expect(result.recoveredEntries).toEqual([]);
    });

    it('never revives a cached reviewer for a definitive miss', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['gone@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map(),
        entryStatus: new Map([['gone@example.com', 'definitive' as const]]),
      }), { previousResolvedMap: { 'gone@example.com': 'ou_stale' } });
      expect(result.policy.reviewers).toEqual([]);
      expect(result.recoveredEntries).toEqual([]);
    });

    it('reuses the last-known-good id for a transient miss', async () => {
      const policy = normalizeFeedbackPolicy({
        enabled: true,
        audience: 'reviewers',
        reviewers: ['oncall@example.com', 'ou_bob'],
      });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map(),
        errored: true,
        entryStatus: new Map([['oncall@example.com', 'transient' as const]]),
      }), { previousResolvedMap: { 'oncall@example.com': 'ou_oncall' } });
      // Order follows config: the recovered email entry sits where the email was.
      expect(result.policy.reviewers).toEqual(['ou_oncall', 'ou_bob']);
      expect(result.transientFailure).toBe(true);
      expect(result.recoveredEntries).toEqual(['oncall@example.com']);
      expect(result.unrecoveredEntries).toEqual([]);
      expect(result.freshMap.size).toBe(0);
    });

    it('reports a transient miss without cache instead of silently converging to empty', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['oncall@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map(),
        errored: true,
        entryStatus: new Map([['oncall@example.com', 'transient' as const]]),
      }));
      expect(result.policy.reviewers).toEqual([]);
      expect(result.transientFailure).toBe(true);
      expect(result.unrecoveredEntries).toEqual(['oncall@example.com']);
    });

    it('falls back to transient classification when errored but no per-entry status is given', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['oncall@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map(),
        errored: true,
      }), { previousResolvedMap: { 'oncall@example.com': 'ou_oncall' } });
      expect(result.policy.reviewers).toEqual(['ou_oncall']);
      expect(result.transientFailure).toBe(true);
      expect(result.recoveredEntries).toEqual(['oncall@example.com']);
    });

    it('treats every entry as transient when the resolver throws', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['a@example.com', 'b@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => { throw new Error('network'); }, {
        previousResolvedMap: { 'a@example.com': 'ou_a', 'b@example.com': 'ou_b' },
      });
      expect(result.policy.reviewers).toEqual(['ou_a', 'ou_b']);
      expect(result.recoveredEntries).toEqual(['a@example.com', 'b@example.com']);
    });

    it('keeps a fresh resolution authoritatively over a stale cached id', async () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['oncall@example.com'] });
      const result = await materializeFeedbackReviewers(policy, async () => ({
        map: new Map([['oncall@example.com', 'ou_fresh']]),
        entryStatus: new Map([['oncall@example.com', 'resolved' as const]]),
      }), { previousResolvedMap: { 'oncall@example.com': 'ou_old' } });
      expect(result.policy.reviewers).toEqual(['ou_fresh']);
      expect(result.freshMap.get('oncall@example.com')).toBe('ou_fresh');
      expect(result.recoveredEntries).toEqual([]);
    });

    it('never calls the resolver for pure-id, everyone or requester policies', async () => {
      const resolve = async () => { throw new Error('should not be called'); };
      const pureIds = normalizeFeedbackPolicy({ enabled: true, audience: 'reviewers', reviewers: ['ou_a', 'on_b'] });
      expect((await materializeFeedbackReviewers(pureIds, resolve)).policy.reviewers).toEqual(['ou_a', 'on_b']);
      const everyone = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
      expect((await materializeFeedbackReviewers(everyone, resolve)).policy).toBe(everyone);
      const requester = normalizeFeedbackPolicy({ enabled: true });
      expect((await materializeFeedbackReviewers(requester, resolve)).policy).toBe(requester);
    });
  });

  describe('buttonAlign', () => {
    it('keeps right alignment on the normalized policy', () => {
      expect(normalizeFeedbackPolicy({ enabled: true, buttonAlign: 'right' }).buttonAlign).toBe('right');
    });

    it('treats left and unset the same and adds no key for either', () => {
      const unset = normalizeFeedbackPolicy({ enabled: true });
      const left = normalizeFeedbackPolicy({ enabled: true, buttonAlign: 'left' });
      expect('buttonAlign' in unset).toBe(false);
      expect('buttonAlign' in left).toBe(false);
      expect(JSON.stringify(left)).toBe(JSON.stringify(unset));
    });

    it.each(['center', 'middle', 'RIGHT', '', 1, null, true, {}])('rejects invalid value %j', value => {
      expect(() => normalizeFeedbackPolicy({ enabled: true, buttonAlign: value })).toThrow('feedback.buttonAlign must be left or right');
    });

    it('survives a persisted snapshot round trip', () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, buttonAlign: 'right' });
      expect(normalizeFeedbackPolicy(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    });
  });

  describe('buttonPlacement', () => {
    it('keeps footer placement on the normalized policy', () => {
      expect(normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' }).buttonPlacement).toBe('footer');
    });

    it('treats standalone and unset the same and adds no key for either', () => {
      const unset = normalizeFeedbackPolicy({ enabled: true });
      const standalone = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'standalone' });
      expect('buttonPlacement' in unset).toBe(false);
      expect('buttonPlacement' in standalone).toBe(false);
      expect(JSON.stringify(standalone)).toBe(JSON.stringify(unset));
    });

    it.each(['inline', 'top', 'FOOTER', '', 1, null, true, {}])('rejects invalid value %j', value => {
      expect(() => normalizeFeedbackPolicy({ enabled: true, buttonPlacement: value })).toThrow('feedback.buttonPlacement must be standalone or footer');
    });

    it('survives a persisted snapshot round trip', () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' });
      expect(normalizeFeedbackPolicy(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    });
  });

  describe('buttonVariant, icon and color', () => {
    const buttons = [
      { key: 'good', label: '好', semantic: 'positive', icon: 'thumbsup_outlined', color: 'green' },
      { key: 'bad', label: '不好', semantic: 'negative', icon: 'down-small-ccm_outlined', color: 'grey-500' },
    ];

    it('treats button and unset the same and adds no key for either', () => {
      const unset = normalizeFeedbackPolicy({ enabled: true });
      expect('buttonVariant' in unset).toBe(false);
      expect(JSON.stringify(normalizeFeedbackPolicy({ enabled: true, buttonVariant: 'button' }))).toBe(JSON.stringify(unset));
      expect(unset.buttons.every(button => !('icon' in button) && !('color' in button))).toBe(true);
    });

    it('keeps the plain variant with its icons and colors through a persisted snapshot', () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, visibleSemantics: ['positive', 'negative'], buttonVariant: 'plain', buttons });
      expect(policy.buttonVariant).toBe('plain');
      expect(policy.buttons).toMatchObject(buttons);
      expect(normalizeFeedbackPolicy(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    });

    it.each(['borderless', 'PLAIN', '', 1, null, true, {}])('rejects variant %j', value => {
      expect(() => normalizeFeedbackPolicy({ enabled: true, buttonVariant: value })).toThrow('feedback.buttonVariant must be button or plain');
    });

    it.each([
      ['icon', 'thumbsup'], ['icon', '_outlined'], ['icon', 'thumbs up_outlined'], ['icon', "a'_outlined"], ['icon', 7], ['icon', null],
      ['color', '#00ff00'], ['color', 'rgba(0,0,0,1)'], ['color', 'Green'], ['color', 'green-5'], ['color', 'green-10000'], ['color', 'green_500'], ['color', ''], ['color', true], ['color', null],
    ])('rejects button %s %j for plain and leaves it out otherwise', (field, value) => {
      const input = { enabled: true, visibleSemantics: ['positive', 'negative'], buttons: [{ ...buttons[0], [field]: value }, buttons[1]] };
      expect(() => normalizeFeedbackPolicy({ ...input, buttonVariant: 'plain' })).toThrow(`feedback.buttons[0].${field} must be a Feishu`);
      for (const bordered of [input, { ...input, buttonVariant: 'button' }]) {
        const { [field as 'icon']: _bad, ...rest } = buttons[0];
        expect(normalizeFeedbackPolicy(bordered).buttons[0]).toEqual({ ...rest, style: 'primary' });
      }
    });

    it.each([
      'lime', 'sunflower', 'lime-350', 'sunflower-350', 'green-350', 'grey-350', 'grey-00', 'grey-650', 'grey-950', 'grey-1000', 'blue-50',
    ])('accepts Feishu color %s', color => {
      const policy = normalizeFeedbackPolicy({ enabled: true, visibleSemantics: ['positive', 'negative'], buttonVariant: 'plain', buttons: [{ ...buttons[0], color }, buttons[1]] });
      expect(policy.buttons[0].color).toBe(color);
    });
  });
});
