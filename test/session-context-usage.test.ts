import { describe, expect, it } from 'vitest';
import { buildContextUsage } from '../src/core/session-context-usage.js';
import type { SessionContextObservation } from '../src/core/cost-calculator.js';

const MEASURED_AT = Date.parse('2026-10-21T08:00:20.000Z');

const qoderObs: SessionContextObservation = {
  measuredAtMs: MEASURED_AT,
  compactions: null,
  source: 'qoder-jsonl',
};

const claudeObs: SessionContextObservation = {
  measuredAtMs: MEASURED_AT,
  compactions: 2,
  source: 'claude-transcript',
};

const codexObs: SessionContextObservation = {
  measuredAtMs: MEASURED_AT,
  compactions: 1,
  source: 'codex-rollout',
};

describe('buildContextUsage', () => {
  it('preserves ratio-only context when usedTokens is 0 and percentUsed is finite in [0, 100]', () => {
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, percentUsed: 12 } },
      contextObservation: qoderObs,
    })).toEqual({
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 12,
      compactions: null,
      measuredAt: MEASURED_AT,
      source: 'qoder-jsonl',
    });

    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, percentUsed: 0 } },
      contextObservation: qoderObs,
    })).toEqual({
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 0,
      compactions: null,
      measuredAt: MEASURED_AT,
      source: 'qoder-jsonl',
    });

    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, percentUsed: 100 } },
      contextObservation: qoderObs,
    })).toEqual({
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 100,
      compactions: null,
      measuredAt: MEASURED_AT,
      source: 'qoder-jsonl',
    });
  });

  it('returns undefined when usedTokens is 0 and percentUsed is absent (Claude/Codex empty)', () => {
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0 } },
      contextObservation: claudeObs,
      statuslineWindowTokens: 200_000,
    })).toBeUndefined();

    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, windowTokens: 258_400 } },
      contextObservation: codexObs,
    })).toBeUndefined();
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['negative', -1],
    ['slightly negative', -0.01],
    ['above 100', 100.01],
    ['large positive', 150],
  ])('rejects invalid ratio-only percentUsed (%s) when usedTokens is 0', (_label, badPercent) => {
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, percentUsed: badPercent } },
      contextObservation: qoderObs,
    })).toBeUndefined();
  });

  it.each([
    ['negative usedTokens', -10],
    ['NaN usedTokens', Number.NaN],
    ['Infinity usedTokens', Number.POSITIVE_INFINITY],
  ])('rejects invalid usedTokens (%s) even when percentUsed is valid', (_label, badUsed) => {
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: badUsed, percentUsed: 12 } },
      contextObservation: qoderObs,
    })).toBeUndefined();
  });

  it('keeps token-based observations unchanged without injecting percentUsed', () => {
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 32_000, windowTokens: 200_000, percentUsed: 16 } },
      contextObservation: qoderObs,
    })).toEqual({
      usedTokens: 32_000,
      windowTokens: 200_000,
      compactions: null,
      measuredAt: MEASURED_AT,
      source: 'qoder-jsonl',
    });

    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 40_000 } },
      contextObservation: claudeObs,
      statuslineWindowTokens: 1_000_000,
    })).toEqual({
      usedTokens: 40_000,
      windowTokens: 1_000_000,
      compactions: 2,
      measuredAt: MEASURED_AT,
      source: 'claude-transcript',
    });
  });

  it('returns undefined when context or contextObservation is missing', () => {
    expect(buildContextUsage({
      snapshot: { context: null },
      contextObservation: qoderObs,
    })).toBeUndefined();
    expect(buildContextUsage({
      snapshot: { context: { usedTokens: 0, percentUsed: 12 } },
      contextObservation: undefined,
    })).toBeUndefined();
  });
});
