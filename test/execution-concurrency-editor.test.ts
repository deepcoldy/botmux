import { describe, expect, it } from 'vitest';
import {
  executionConcurrencyConfigFromDraft,
  executionConcurrencyDraftFromConfig,
} from '../src/dashboard/web/execution-concurrency-editor.js';

describe('execution concurrency Dashboard form', () => {
  it('round-trips every visible field without requiring raw JSON', () => {
    const value = {
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 5,
      perInitiator: { ou_one: 1, ou_zero: 0, ou_unlimited: 'unlimited' as const },
      maxQueuedSessions: 50,
      maxWaitMs: 60_000,
      maxInputsPerSession: 12,
      maxInputBytes: 2048,
      exemptScheduledPerCreator: true,
    };
    const draft = executionConcurrencyDraftFromConfig(value, 'global');
    expect(draft.perInitiator.split('\n')).toEqual(['ou_one=1', 'ou_zero=0', 'ou_unlimited=unlimited']);
    expect(executionConcurrencyConfigFromDraft(draft)).toEqual(value);
  });

  it('keeps Bot inheritance distinct from an explicit off or unlimited override', () => {
    const inherited = executionConcurrencyDraftFromConfig(null, 'bot');
    expect(executionConcurrencyConfigFromDraft(inherited)).toBeNull();
    expect(executionConcurrencyConfigFromDraft({ ...inherited, enabled: 'off', totalPerBot: 'unlimited' }))
      .toEqual({ enabled: false, totalPerBot: 'unlimited' });
    expect(executionConcurrencyConfigFromDraft({ ...inherited, defaultPerInitiator: '0' }))
      .toEqual({ defaultPerInitiator: 0 });
  });

  it('rejects malformed limits and ambiguous per-initiator rows before save', () => {
    const draft = executionConcurrencyDraftFromConfig({ enabled: true }, 'global');
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, totalPerBot: '-1' })).toThrow(/totalPerBot/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, defaultPerInitiator: '1.5' })).toThrow(/defaultPerInitiator/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, perInitiator: 'ou_missing_separator' })).toThrow(/ID=limit/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, perInitiator: 'ou_same=1\nou_same=2' })).toThrow(/duplicate/);
  });
});
