import { validateReviewerEntries, type FeedbackAudience, type FeedbackReason, type FeedbackReviewerWarnings } from '../../services/feedback-policy.js';
import type { FeedbackPolicyLayer } from '../../services/feedback-policy-resolver.js';

export const MAX_FEEDBACK_REVIEWERS = 50;
export const MAX_FEEDBACK_REASONS = 6;
export const MAX_NEW_FEEDBACK_REASON_LENGTH = 24;

export const ONCALL_FEEDBACK_PRESET_REASONS = [
  { key: 'wrong_cause', label: '根因不对' },
  { key: 'missed', label: '漏了真实问题' },
  { key: 'noise', label: '其实是噪音' },
  { key: 'outdated', label: '知识过时' },
] as const satisfies readonly FeedbackReason[];

export interface FeedbackDraft {
  enabled: boolean;
  audience: FeedbackAudience;
  reviewers: string[];
  allowReselect: boolean;
  reasons: FeedbackReason[];
  commentEnabled: boolean;
  commentRequired: boolean;
  extra: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseFeedbackDraft(policy: unknown): FeedbackDraft {
  const { enabled, audience, reviewers, allowReselect, negativeFollowup, ...extra } = asRecord(policy);
  const { reasons, comment, ...extraFollowup } = asRecord(negativeFollowup);
  const { enabled: commentEnabled, required: commentRequired, ...extraComment } = asRecord(comment);
  return {
    enabled: enabled === true,
    audience: audience === 'reviewers' || audience === 'everyone' ? audience : 'requester',
    reviewers: Array.isArray(reviewers) ? reviewers.filter((entry): entry is string => typeof entry === 'string') : [],
    allowReselect: allowReselect === true,
    reasons: Array.isArray(reasons) ? reasons.flatMap(reason => {
      const { key, label } = asRecord(reason);
      return typeof key === 'string' && typeof label === 'string' ? [{ key, label }] : [];
    }) : [],
    commentEnabled: commentEnabled !== false,
    commentRequired: commentRequired === true,
    extra: { ...extra, negativeFollowup: { ...extraFollowup, comment: extraComment } },
  };
}

export function filterFeedbackReviewerWarnings(
  warnings: unknown,
  reviewers: readonly string[],
): FeedbackReviewerWarnings | undefined {
  const fields = asRecord(warnings);
  const matching = (entries: unknown) => Array.isArray(entries)
    ? reviewers.map(reviewer => reviewer.trim()).filter(reviewer => entries.includes(reviewer))
    : [];
  const unresolved = matching(fields.unresolved);
  const transient = matching(fields.transient);
  if (unresolved.length || transient.length) return { unresolved, transient };
}

export function applyOncallFeedbackPreset(
  draft: FeedbackDraft,
  presetReasons: readonly FeedbackReason[] = ONCALL_FEEDBACK_PRESET_REASONS,
): FeedbackDraft {
  const reasons = [...draft.reasons];
  const keys = new Set(reasons.map(reason => reason.key));
  for (const reason of presetReasons) {
    if (reasons.length >= MAX_FEEDBACK_REASONS) break;
    if (keys.has(reason.key)) continue;
    reasons.push(reason);
    keys.add(reason.key);
  }
  return {
    ...draft,
    enabled: true,
    audience: draft.audience === 'requester' ? 'reviewers' : draft.audience,
    reasons,
    commentEnabled: true,
    commentRequired: false,
  };
}

export function validateReviewerToken(raw: string): boolean {
  const token = raw.trim();
  if (/[\s,;]/.test(token)) return false;
  try {
    validateReviewerEntries([token]);
    return true;
  } catch {
    return false;
  }
}

function validateWecomReviewerToken(token: string): boolean {
  return token.length > 0 && token.length <= 256 && token !== '*' && !/[\s\0]/.test(token);
}

export function addReviewersFromInput(
  existing: readonly string[],
  rawInput: string,
  provider: 'lark' | 'wecom' = 'lark',
): {
  reviewers: string[];
  invalid: string[];
  limitExceeded: boolean;
} {
  const reviewers = new Set(existing);
  const invalid = new Set<string>();
  let limitExceeded = false;
  const separator = provider === 'wecom' ? /\s+/ : /[\s,;]+/;
  const validate = provider === 'wecom' ? validateWecomReviewerToken : validateReviewerToken;
  for (const token of rawInput.split(separator).filter(Boolean)) {
    if (!validate(token)) invalid.add(token);
    else if (reviewers.has(token)) continue;
    else if (reviewers.size >= MAX_FEEDBACK_REVIEWERS) limitExceeded = true;
    else reviewers.add(token);
  }
  return { reviewers: [...reviewers], invalid: [...invalid], limitExceeded };
}

export function makeReasonKey(label: string, existingKeys: ReadonlySet<string>): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  if (slug && !existingKeys.has(slug)) return slug;
  const prefix = slug || 'reason';
  let index = slug ? 2 : 1;
  while (existingKeys.has(`${prefix}_${index}`)) index += 1;
  return `${prefix}_${index}`;
}

export function feedbackDraftPolicy(draft: FeedbackDraft): FeedbackPolicyLayer {
  if (!draft.enabled) return { enabled: false };
  const { negativeFollowup, ...extra } = draft.extra;
  const { comment, ...extraFollowup } = asRecord(negativeFollowup);
  return {
    ...extra,
    enabled: true,
    audience: draft.audience,
    reviewers: draft.audience === 'reviewers' ? [...draft.reviewers] : [],
    allowReselect: draft.allowReselect,
    negativeFollowup: {
      ...extraFollowup,
      reasons: draft.reasons.map(reason => ({ ...reason })),
      comment: {
        ...asRecord(comment),
        enabled: draft.commentEnabled,
        required: draft.commentEnabled && draft.commentRequired,
      },
    },
  };
}

export function buildFeedbackPolicyPayload(draft: FeedbackDraft):
  { ok: true; payload: FeedbackPolicyLayer } | { ok: false; error: 'botDefaults.feedbackReviewersRequired' } {
  if (draft.enabled && draft.audience === 'reviewers' && draft.reviewers.length === 0) {
    return { ok: false, error: 'botDefaults.feedbackReviewersRequired' };
  }
  return { ok: true, payload: feedbackDraftPolicy(draft) };
}
