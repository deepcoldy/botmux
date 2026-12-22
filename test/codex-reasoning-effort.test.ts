import { describe, expect, it } from 'vitest';
import {
  GROK_COMMON_REASONING_EFFORTS,
  GROK_REASONING_EFFORTS,
  cliModelMayKeepReasoningEffort,
  cliModelSupportsReasoningEffort,
  codexModelSupportsReasoningEffort,
  codexReasoningEffortsForModel,
  isBackendVariantCliId,
  isConfigurableReasoningCliId,
  reasoningEffortsForCliModel,
} from '../src/services/codex-reasoning-effort.js';

describe('Doubao CLI reasoning efforts', () => {
  it('offers the five CLI levels independently of the provider model and rejects ultra', () => {
    expect(isConfigurableReasoningCliId('doubao')).toBe(true);
    for (const model of [undefined, 'Auto', '豆包 2.1 Lite', '豆包 2.1 Pro', 'DeepSeek V4.1 Flash', 'GPT-6.1 Sol', '豆包 2.1 Turbo', 'future-model']) {
      expect(reasoningEffortsForCliModel('doubao', model)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(cliModelSupportsReasoningEffort('doubao', model, 'max')).toBe(true);
      expect(cliModelSupportsReasoningEffort('doubao', model, 'ultra')).toBe(false);
    }
  });

  const catalog = [
    { slug: '5', reasoningEfforts: ['low', 'medium', 'high'] },
    { slug: '15760165378', reasoningEfforts: ['low', 'high', 'max'] },
    { slug: '11252080386', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { slug: 'legacy', reasoningEfforts: undefined },
  ];

  it('narrows to the live per-model catalogue subset when provided', () => {
    expect(reasoningEffortsForCliModel('doubao', '5', catalog)).toEqual(['low', 'medium', 'high']);
    // Canonical BotMux ordering is applied to the advertised subset.
    expect(reasoningEffortsForCliModel('doubao', '15760165378', catalog)).toEqual(['low', 'high', 'max']);
    expect(reasoningEffortsForCliModel('doubao', '11252080386', catalog)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // Case-insensitive slug match.
    expect(reasoningEffortsForCliModel('doubao', 'DOUBAO-PRO', [{ slug: 'doubao-pro', reasoningEfforts: ['low'] }])).toEqual(['low']);
    // A catalogue row without usable levels, a missing model or no catalogue
    // all fall back to the static full set.
    expect(reasoningEffortsForCliModel('doubao', 'legacy', catalog)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(reasoningEffortsForCliModel('doubao', 'unknown', catalog)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(reasoningEffortsForCliModel('doubao', '5', null)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('validates against the catalog for supports and the keep-rule', () => {
    expect(cliModelSupportsReasoningEffort('doubao', '15760165378', 'max', catalog)).toBe(true);
    expect(cliModelSupportsReasoningEffort('doubao', '15760165378', 'medium', catalog)).toBe(false);
    expect(cliModelSupportsReasoningEffort('doubao', '15760165378', 'xhigh', catalog)).toBe(false);
    // The keep-rule forwards the catalog when one is available.
    expect(cliModelMayKeepReasoningEffort('doubao', '15760165378', 'medium', catalog)).toBe(false);
    expect(cliModelMayKeepReasoningEffort('doubao', '15760165378', 'low', catalog)).toBe(true);
    // Without a catalog the static set remains the permissive fallback.
    expect(cliModelMayKeepReasoningEffort('doubao', '15760165378', 'medium')).toBe(true);
    // ultra is never accepted for Doubao even if a (future) catalog lists it.
    expect(reasoningEffortsForCliModel('doubao', '5', [{ slug: '5', reasoningEfforts: ['low', 'ultra'] }])).toEqual(['low']);
  });
});

describe('Kimi managed K3 reasoning efforts', () => {
  it('accepts only the native K3 levels on managed K3 model aliases', () => {
    expect(isConfigurableReasoningCliId('kimi')).toBe(true);
    for (const model of ['kimi-code/k3', 'kimi-code/k3-256k']) {
      expect(reasoningEffortsForCliModel('kimi', model)).toEqual(['low', 'high', 'max']);
      expect(cliModelSupportsReasoningEffort('kimi', model, 'max')).toBe(true);
      expect(cliModelSupportsReasoningEffort('kimi', model, 'medium')).toBe(false);
    }
    for (const model of [undefined, 'custom-provider/model', 'kimi-code/kimi-for-coding-highspeed']) {
      expect(reasoningEffortsForCliModel('kimi', model)).toEqual([]);
    }
  });
});

describe('Codex model-aware reasoning efforts', () => {
  it('locks every GPT-6 model to the runtime-verified effort set', () => {
    expect(codexReasoningEffortsForModel('gpt-6.1-sol')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(codexReasoningEffortsForModel('gpt-6-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(codexReasoningEffortsForModel('gpt-6-sol')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(codexReasoningEffortsForModel('gpt-6-luna')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('exposes six levels only for sol and terra', () => {
    expect(codexReasoningEffortsForModel('gpt-5.6-sol')).toContain('ultra');
    expect(codexReasoningEffortsForModel('gpt-5.6-terra')).toContain('ultra');
  });

  it('routes ultra on both Codex clients and normalises GPT-6 names', () => {
    for (const model of ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra']) {
      for (const cliId of ['codex', 'codex-app']) {
        expect(cliModelSupportsReasoningEffort(cliId, model, 'ultra')).toBe(true);
      }
    }
    expect(codexReasoningEffortsForModel(' GPT-6-Astra ')).toContain('ultra');
    for (const cliId of ['codex', 'codex-app']) {
      expect(cliModelSupportsReasoningEffort(cliId, 'gpt-6-luna', 'ultra')).toBe(false);
      expect(cliModelSupportsReasoningEffort(cliId, 'gpt-6-luna', 'max')).toBe(true);
    }
  });

  it('allows max but not ultra for luna', () => {
    expect(codexModelSupportsReasoningEffort('gpt-5.6-luna', 'max')).toBe(true);
    expect(codexModelSupportsReasoningEffort('gpt-5.6-luna', 'ultra')).toBe(false);
  });

  it('resolves provider-prefixed config values to the same table row', () => {
    for (const model of ['gpt-6-luna', 'gateway/gpt-6-luna', 'custom.gateway/gpt-6-luna', ' CUSTOM.Gateway/GPT-6-Luna ']) {
      expect(codexReasoningEffortsForModel(model)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(codexModelSupportsReasoningEffort(model, 'max')).toBe(true);
      expect(codexModelSupportsReasoningEffort(model, 'ultra')).toBe(false);
    }
    expect(codexReasoningEffortsForModel('custom.gateway/gpt-6.1-sol')).toContain('ultra');
    // A slash-less `custom.<bare-model>` value has no final slash to strip the
    // prefix with, so the explicit `custom.` removal must do the work.
    expect(codexReasoningEffortsForModel('custom.gpt-6-luna')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(codexModelSupportsReasoningEffort('custom.gpt-6-luna', 'max')).toBe(true);
    expect(codexModelSupportsReasoningEffort('custom.gpt-6-luna', 'ultra')).toBe(false);
    // The keep-rule runs where no catalogue is available. A prefix-mapped row
    // is only a fallback inference about the bare suffix, so a saved level on
    // the full prefixed slug is kept (a catalogue-backed save may have
    // verified it); the launch gate adjudicates with the live catalogue. A
    // direct bare-name row still enforces its verified ceiling.
    expect(cliModelMayKeepReasoningEffort('codex', 'custom.gateway/gpt-6-luna', 'max')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex', 'custom.gateway/gpt-6-luna', 'ultra')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex-app', 'gateway/gpt-6-luna', 'ultra')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex', 'gpt-6-luna', 'ultra')).toBe(false);
  });

  it('keeps catalogue lookups on the verbatim slug, not the stripped key', () => {
    const catalog = [
      { slug: 'gateway/gpt-6-luna', reasoningEfforts: ['low', 'medium', 'high'] },
      { slug: 'gpt-6-luna', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ];
    expect(codexReasoningEffortsForModel('gateway/gpt-6-luna', catalog)).toEqual(['low', 'medium', 'high']);
  });

  it('lets an exact catalogue answer for the full prefixed slug stay catalog-first', () => {
    // R2 P2 regression: a gateway catalogue may advertise MORE levels for the
    // exact prefixed slug than the bare model's static row. Prefix normalization
    // must not turn the inferred fallback row into a cap over that verdict;
    // catalogue-verified saved levels (e.g. ultra) must survive save and reload.
    const widePrefixedCatalog = [
      { slug: 'gateway/gpt-6-luna', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    ];
    const six = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(codexReasoningEffortsForModel('gateway/gpt-6-luna', widePrefixedCatalog)).toEqual(six);
    expect(codexModelSupportsReasoningEffort('gateway/gpt-6-luna', 'ultra', widePrefixedCatalog)).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex', 'gateway/gpt-6-luna', 'ultra')).toBe(true);

    // The direct bare-name row still caps a catalogue that tries to widen it.
    const wideBareCatalog = [
      { slug: 'gpt-6-luna', reasoningEfforts: six },
    ];
    expect(codexReasoningEffortsForModel('gpt-6-luna', wideBareCatalog)).toEqual(five);
    expect(codexModelSupportsReasoningEffort('gpt-6-luna', 'ultra', wideBareCatalog)).toBe(false);

    // A catalogue that narrows the prefixed slug still narrows; without any
    // catalogue answer the stripped fallback row restores the max fix.
    const narrowPrefixedCatalog = [
      { slug: 'gateway/gpt-6-luna', reasoningEfforts: ['low', 'medium', 'high'] },
    ];
    expect(codexReasoningEffortsForModel('gateway/gpt-6-luna', narrowPrefixedCatalog)).toEqual(['low', 'medium', 'high']);
    expect(codexReasoningEffortsForModel('gateway/gpt-6-luna')).toEqual(five);
  });

  it('adds native Seed Ultra orchestration without inventing a Max inference tier', () => {
    for (const model of ['seed-evolving', 'seed-2.1-pro', 'seed-2.1-turbo']) {
      for (const cliId of ['codex', 'codex-app']) {
        expect(reasoningEffortsForCliModel(cliId, model)).toContain('ultra');
        expect(cliModelSupportsReasoningEffort(cliId, model, 'max')).toBe(false);
      }
    }
    expect(codexReasoningEffortsForModel(' SEED-2.1-PRO ')).toContain('ultra');
    expect(codexReasoningEffortsForModel('seed-custom')).not.toContain('ultra');
    expect(reasoningEffortsForCliModel('traex', 'seed-2.1-pro')).not.toContain('ultra');
  });

  it('maps transport-prefixed Seed names to the Ultra row and keeps the direct ceiling on reload', () => {
    const seedUltraFive = ['low', 'medium', 'high', 'xhigh', 'ultra'];
    for (const model of ['gateway/seed-evolving', 'custom.gateway/seed-2.1-pro', 'custom.seed-2.1-turbo']) {
      expect(codexReasoningEffortsForModel(model)).toEqual(seedUltraFive);
      expect(cliModelSupportsReasoningEffort('codex', model, 'ultra')).toBe(true);
      expect(cliModelSupportsReasoningEffort('codex-app', model, 'max')).toBe(false);
    }
    // The exact bare name is a directly verified row: the config-load keep-rule
    // enforces its ceiling (ultra keepable, the unverified max not keepable).
    expect(cliModelMayKeepReasoningEffort('codex', 'seed-2.1-pro', 'ultra')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex', 'seed-2.1-pro', 'max')).toBe(false);
    // A prefix-stripped row is only a fallback inference about the bare suffix:
    // a saved level on the full prefixed slug stays keepable for a catalogue
    // backed save, and the launch gate adjudicates with the live catalogue.
    expect(cliModelMayKeepReasoningEffort('codex', 'gateway/seed-2.1-pro', 'ultra')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('codex', 'gateway/seed-2.1-pro', 'max')).toBe(true);
  });

  it('fails closed to the four-level common intersection for unknown models', () => {
    expect(codexReasoningEffortsForModel('custom-model')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(codexModelSupportsReasoningEffort('', 'max')).toBe(false);
  });
});
describe('Grok model-aware reasoning efforts', () => {
  it('limits backend variants to local or remote TraeX launch paths', () => {
    expect(isBackendVariantCliId('traex')).toBe(true);
    expect(isBackendVariantCliId('remote-runner')).toBe(true);
    expect(isBackendVariantCliId('codex')).toBe(false);
    expect(isBackendVariantCliId(undefined)).toBe(false);
  });

  it('treats grok as a configurable reasoning CLI', () => {
    expect(isConfigurableReasoningCliId('grok')).toBe(true);
    expect(isConfigurableReasoningCliId('codex')).toBe(true);
    expect(isConfigurableReasoningCliId('traex')).toBe(true);
    expect(isConfigurableReasoningCliId('remote-runner')).toBe(true);
    expect(isConfigurableReasoningCliId('claude-code')).toBe(true);
    expect(isConfigurableReasoningCliId('opencode')).toBe(false);
  });

  it.each(['grok-4.6', 'grok-4.7', 'grok-4.7-build-fast', ' GROK-4.7-BUILD-FAST '])('exposes the advertised xhigh level for %s', model => {
    expect(reasoningEffortsForCliModel('grok', model)).toEqual(GROK_REASONING_EFFORTS);
    expect(cliModelSupportsReasoningEffort('grok', model, 'xhigh')).toBe(true);
    expect(cliModelSupportsReasoningEffort('grok', model, 'max')).toBe(false);
    expect(cliModelSupportsReasoningEffort('grok', model, 'ultra')).toBe(false);
  });

  it('fails closed to the three-level intersection for grok-4.5 and unknown models', () => {
    expect(reasoningEffortsForCliModel('grok', 'grok-4.5')).toEqual(GROK_COMMON_REASONING_EFFORTS);
    expect(reasoningEffortsForCliModel('grok', 'custom-model')).toEqual(GROK_COMMON_REASONING_EFFORTS);
    expect(cliModelSupportsReasoningEffort('grok', 'grok-4.5', 'xhigh')).toBe(false);
    expect(cliModelSupportsReasoningEffort('grok', 'grok-4.6', 'high')).toBe(true);
  });
});

describe('TraeX model-aware reasoning efforts', () => {
  it.each(['GPT-6.2-Sol', 'gpt-6.2-sol', 'GPT-6.2-Astra'])('offers the four static TraeX levels for %s', model => {
    expect(reasoningEffortsForCliModel('traex', model)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(cliModelSupportsReasoningEffort('traex', model, 'xhigh')).toBe(true);
    expect(cliModelSupportsReasoningEffort('traex', model, 'max')).toBe(false);
    expect(cliModelSupportsReasoningEffort('traex', model, 'ultra')).toBe(false);
  });

  it.each([
    'GLM-5.4', 'glm-5.4',
    'DeepSeek-V4.1-Flash', 'deepseek-v4.1-flash',
    // Current 0.221 catalog slug with the dated revision suffix.
    'DeepSeek-V4.1-Flash-1214', 'deepseek-v4.1-flash-1214',
  ])(
    'offers low/medium/high/max static TraeX levels for %s (#5428)',
    model => {
      expect(reasoningEffortsForCliModel('traex', model)).toEqual(['low', 'medium', 'high', 'max']);
      expect(cliModelSupportsReasoningEffort('traex', model, 'max')).toBe(true);
      expect(cliModelSupportsReasoningEffort('traex', model, 'xhigh')).toBe(false);
      expect(cliModelSupportsReasoningEffort('traex', model, 'ultra')).toBe(false);
    },
  );

  it.each(['Seed-Code-UltraFast', 'Doubao-Seed-2.1-Lite', 'Doubao-Seed-Evolving'])(
    'reports no static TraeX reasoning levels for non-reasoning catalog model %s (#5428)',
    model => {
      expect(reasoningEffortsForCliModel('traex', model)).toEqual([]);
      expect(cliModelSupportsReasoningEffort('traex', model, 'low')).toBe(false);
      expect(cliModelSupportsReasoningEffort('traex', model, 'medium')).toBe(false);
      expect(cliModelSupportsReasoningEffort('traex', model, 'high')).toBe(false);
    },
  );

  it('uses the TraeX catalog levels for known models and fails closed otherwise', () => {
    expect(reasoningEffortsForCliModel('traex', 'GPT-5.5')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(cliModelSupportsReasoningEffort('traex', 'GPT-5.5', 'xhigh')).toBe(true);
    expect(cliModelSupportsReasoningEffort('traex', 'GPT-5.5', 'max')).toBe(false);
    for (const model of ['gpt-5.4-mini', 'gpt-5.3-codex', 'codex-auto-review']) {
      expect(reasoningEffortsForCliModel('traex', model)).toEqual(['low', 'medium', 'high', 'xhigh']);
      expect(cliModelSupportsReasoningEffort('traex', model, 'xhigh')).toBe(true);
    }
    expect(cliModelSupportsReasoningEffort('traex', 'DeepSeek-V4-Pro', 'xhigh')).toBe(false);
    for (const model of ['Seed-Evolving', 'Seed-2.1-Pro', 'Seed-2.1-Turbo', 'Seed-Code']) {
      expect(reasoningEffortsForCliModel('traex', model)).toEqual([]);
      expect(cliModelSupportsReasoningEffort('traex', model, 'medium')).toBe(false);
    }
    expect(reasoningEffortsForCliModel('traex', undefined)).toEqual(['low', 'medium', 'high']);
    expect(cliModelSupportsReasoningEffort('traex', undefined, 'medium')).toBe(true);
    expect(reasoningEffortsForCliModel('traex', 'custom-model')).toEqual(['low', 'medium', 'high']);
    expect(cliModelSupportsReasoningEffort('traex', 'custom-model', 'medium')).toBe(true);
    expect(cliModelSupportsReasoningEffort('traex', 'custom-model', 'xhigh')).toBe(false);
    expect(reasoningEffortsForCliModel('remote-runner', 'GPT-5.6-Sol'))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(cliModelSupportsReasoningEffort('remote-runner', 'GPT-5.6-Sol', 'xhigh')).toBe(true);
    expect(reasoningEffortsForCliModel('remote-runner', 'provider-specific-model'))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  });
});

describe('Claude model-aware reasoning efforts', () => {
  it('offers all five levels on every non-haiku model', () => {
    // Mirrors claude-code.ts modelChoices (aliases + pinned 5-series ids).
    for (const m of ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'opus', 'sonnet', 'fable']) {
      expect(reasoningEffortsForCliModel('claude-code', m)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }
  });

  it('offers nothing for haiku, which takes no effort parameter but IS selectable', () => {
    // Both spellings appear in modelChoices, so this pair is reachable from setup
    // and the dashboard; without the guard it would be accepted and never honoured.
    for (const m of ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'haiku']) {
      expect(reasoningEffortsForCliModel('claude-code', m)).toEqual([]);
      expect(cliModelSupportsReasoningEffort('claude-code', m, 'max')).toBe(false);
      expect(cliModelSupportsReasoningEffort('claude-code', m, 'low')).toBe(false);
    }
  });

  it('offers the full set for gateway aliases and unrecognised names', () => {
    // A relay/model_hub alias cannot be matched to a capability row. Capping it
    // would silently deny max to every gateway user; an unsupported level only
    // costs a CLI warning, a missing one is unrecoverable from config.
    for (const m of ['model_hub/es1_orange_o50[1m]', 'some-future-claude', undefined]) {
      expect(reasoningEffortsForCliModel('claude-code', m)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }
  });

  it('never offers ultra, which claude rejects outright', () => {
    for (const m of [undefined, 'claude-opus-5', 'claude-opus-4-6']) {
      expect(reasoningEffortsForCliModel('claude-code', m)).not.toContain('ultra');
    }
  });
});
