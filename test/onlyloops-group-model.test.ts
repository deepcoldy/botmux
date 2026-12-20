import { describe, expect, it } from 'vitest';
import {
  groupModelSettings,
  isGroupModelCliId,
  normalizeGroupDefaultModels,
  parseGroupDefaultModels,
} from '../src/core/group-default-models.js';

describe('OnlyLoops group default model support', () => {
  it('accepts onlyloops in group default models with model and reasoningEffort while rejecting serviceTier', () => {
    expect(isGroupModelCliId('onlyloops')).toBe(true);
    const parsed = parseGroupDefaultModels({
      onlyloops: { model: 'openai/gpt-5', reasoningEffort: 'high' },
    });
    expect(parsed.onlyloops).toEqual({ model: 'openai/gpt-5', reasoningEffort: 'high' });
    expect(groupModelSettings(parsed.onlyloops)).toEqual({ model: 'openai/gpt-5', reasoningEffort: 'high' });

    const normalized = normalizeGroupDefaultModels({
      oc_group_1: { onlyloops: 'anthropic/claude-sonnet-4-6' },
    });
    expect(normalized.oc_group_1?.onlyloops).toBe('anthropic/claude-sonnet-4-6');

    expect(() => parseGroupDefaultModels({
      onlyloops: { model: 'openai/gpt-5', serviceTier: 'priority' },
    })).toThrow('unsupported_service_tier');
  });
});
