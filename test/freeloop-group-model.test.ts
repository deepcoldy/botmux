import { describe, expect, it } from 'vitest';
import {
  groupModelSettings,
  isGroupModelCliId,
  normalizeGroupDefaultModels,
  parseGroupDefaultModels,
} from '../src/core/group-default-models.js';

describe('FreeLoop group default model support', () => {
  it('accepts freeloop in group default models with model and reasoningEffort while rejecting serviceTier', () => {
    expect(isGroupModelCliId('freeloop')).toBe(true);
    const parsed = parseGroupDefaultModels({
      freeloop: { model: 'openai/gpt-5', reasoningEffort: 'high' },
    });
    expect(parsed.freeloop).toEqual({ model: 'openai/gpt-5', reasoningEffort: 'high' });
    expect(groupModelSettings(parsed.freeloop)).toEqual({ model: 'openai/gpt-5', reasoningEffort: 'high' });

    const normalized = normalizeGroupDefaultModels({
      oc_group_1: { freeloop: 'anthropic/claude-sonnet-4-6' },
    });
    expect(normalized.oc_group_1?.freeloop).toBe('anthropic/claude-sonnet-4-6');

    expect(() => parseGroupDefaultModels({
      freeloop: { model: 'openai/gpt-5', serviceTier: 'priority' },
    })).toThrow('unsupported_service_tier');
  });
});
