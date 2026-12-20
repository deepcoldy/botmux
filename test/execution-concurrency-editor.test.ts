import { describe, expect, it } from 'vitest';
import type { ExecutionConcurrencyConfig } from '../src/core/execution-capacity-policy.js';
import {
  executionConcurrencyConfigFromDraft,
  executionConcurrencyDraftFromConfig,
} from '../src/dashboard/web/execution-concurrency-editor.js';

describe('execution concurrency Dashboard form', () => {
  it('round-trips every supported field, including newer queue/release/recovery settings', () => {
    const value: ExecutionConcurrencyConfig = {
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 5,
      perInitiator: { ou_one: 1, ou_zero: 0, ou_unlimited: 'unlimited' },
      maxQueuedSessions: 50,
      maxWaitMs: 60_000,
      maxInputsPerSession: 12,
      maxInputBytes: 2048,
      exemptScheduledPerCreator: true,
      queueStrategy: 'continuous_delivery',
      warmContinuationWindowMs: 0,
      releaseOnDeliveredFinal: false,
      postTerminalIdleGraceMs: 1500,
      postTerminalStaleMs: 60_001,
      idleUnsettledStaleMs: 'unlimited',
      reservedStaleMs: 60_003,
      usageLimitReleaseMs: 60_004,
      reconciliationStaleMs: 60_005,
      executionStaleMs: 60_006,
      staleExecutionRelease: true,
      maxColdStartsPerDrain: 2,
      coldStartSpacingMs: 250,
    };
    const draft = executionConcurrencyDraftFromConfig(value, 'global');
    expect(draft.perInitiator.split('\n')).toEqual(['ou_one=1', 'ou_zero=0', 'ou_unlimited=unlimited']);
    expect(draft.releaseOnDeliveredFinal).toBe('off');
    expect(executionConcurrencyConfigFromDraft(draft)).toEqual(value);
    expect(executionConcurrencyConfigFromDraft({ ...draft, totalPerBot: '7' }))
      .toEqual({ ...value, totalPerBot: 7 });
  });

  it('keeps legacy forms and Bot inheritance distinct from explicit off, strategy, or unlimited overrides', () => {
    const legacy: ExecutionConcurrencyConfig = { enabled: true, totalPerBot: 3, exemptScheduledPerCreator: false };
    expect(executionConcurrencyConfigFromDraft(executionConcurrencyDraftFromConfig(legacy, 'global'))).toEqual(legacy);

    const inherited = executionConcurrencyDraftFromConfig(null, 'bot');
    expect(executionConcurrencyConfigFromDraft(inherited)).toBeNull();
    expect(executionConcurrencyConfigFromDraft({ ...inherited, enabled: 'off', totalPerBot: 'unlimited' }))
      .toEqual({ enabled: false, totalPerBot: 'unlimited' });
    expect(executionConcurrencyConfigFromDraft({ ...inherited, defaultPerInitiator: '0' }))
      .toEqual({ defaultPerInitiator: 0 });
    expect(executionConcurrencyConfigFromDraft({ ...inherited,
      queueStrategy: 'fair_round_robin', releaseOnDeliveredFinal: 'off', staleExecutionRelease: 'off' }))
      .toEqual({ queueStrategy: 'fair_round_robin', releaseOnDeliveredFinal: false, staleExecutionRelease: false });
  });

  it('rejects malformed limits and ambiguous per-initiator rows before save', () => {
    const draft = executionConcurrencyDraftFromConfig({ enabled: true }, 'global');
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, totalPerBot: '-1' })).toThrow(/totalPerBot/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, defaultPerInitiator: '1.5' })).toThrow(/defaultPerInitiator/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, perInitiator: 'ou_missing_separator' })).toThrow(/ID=limit/);
    expect(() => executionConcurrencyConfigFromDraft({ ...draft, perInitiator: 'ou_same=1\nou_same=2' })).toThrow(/duplicate/);
  });
});
