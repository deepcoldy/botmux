import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDoubaoModelCapabilitiesJson } from '../src/adapters/cli/doubao.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import {
  catalogModelLabels, fetchDetectedModels, resolveCatalogModelValue, type ModelCapabilities,
} from '../src/dashboard/web/bot-defaults.js';
import { ModelPickerField } from '../src/dashboard/web/field-controls.js';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const catalog = [
  { id: 'auto-id', name: 'Auto' },
  { id: 'lite-id', name: '豆包 Lite' },
  { id: 'sol-id', name: 'GPT 6.1 Sol' },
];
const json = (models: unknown[]) => JSON.stringify({ result: { models } });
const capabilities = parseDoubaoModelCapabilitiesJson(json(catalog))!;
const previousFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = previousFetch; vi.restoreAllMocks(); });

describe('Doubao display catalog', () => {
  it('keeps human names separately from authoritative launch IDs through the API', async () => {
    const response = await buildModelChoicesResponse('doubao', {
      capabilitiesDetector: async () => capabilities,
      runtimeContext: 'doubao-display-fixture',
    });
    expect(response.models).toEqual(['auto-id', 'lite-id', 'sol-id']);
    expect(response.modelCapabilities).toEqual(capabilities);
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => response } as Response));
    expect((await fetchDetectedModels('doubao'))?.modelCapabilities).toEqual(capabilities);
  });

  it('rejects erroneous envelopes and avoids guessing conflicting names for one ID', () => {
    expect(parseDoubaoModelCapabilitiesJson('invalid')).toBeNull();
    expect(parseDoubaoModelCapabilitiesJson(JSON.stringify({ is_error: true, result: { models: catalog } }))).toBeNull();
    expect(parseDoubaoModelCapabilitiesJson(json([
      { id: 'same', name: 'First' }, { id: 'same', name: 'Second' }, { id: 'plain' },
    ]))).toEqual([{ slug: 'same', aliases: ['First', 'Second'], serviceTiers: [] }, { slug: 'plain', serviceTiers: [] }]);
  });

  it('preserves unique name-only entries for older catalogs', () => {
    const entries = parseDoubaoModelCapabilitiesJson(json([{ name: 'Legacy' }, { name: 'Legacy' }, { name: 'Unique' }]))!;
    expect(entries)
      .toEqual([{ slug: 'Unique', displayName: 'Unique', serviceTiers: [], nameAliasesComplete: false }]);
    expect(resolveCatalogModelValue('Unique', entries)).toBe('Unique');
    expect(resolveCatalogModelValue('unique', entries)).toBe('unique');
  });

  it('disambiguates equal display names and ignores unlisted labels', () => {
    expect(catalogModelLabels(['a', 'b'], [
      { slug: 'a', displayName: 'Shared', serviceTiers: [] },
      { slug: 'b', displayName: 'Shared', serviceTiers: [] },
      { slug: 'stale', displayName: 'Old', serviceTiers: [] },
    ])).toEqual({ a: 'Shared (a)', b: 'Shared (b)' });
  });

  it('only resolves a unique name and never treats an ID as another entry name', () => {
    expect(resolveCatalogModelValue('GPT-6.1 Sol', capabilities)).toBe('sol-id');
    expect(resolveCatalogModelValue('private-model', capabilities)).toBe('private-model');
    const ambiguous: ModelCapabilities[] = [
      { slug: 'a', displayName: 'Same', serviceTiers: [] },
      { slug: 'b', displayName: 'Same', serviceTiers: [] },
      { slug: 'c', displayName: 'a', serviceTiers: [] },
    ];
    expect(resolveCatalogModelValue('Same', ambiguous)).toBe('Same');
    expect(resolveCatalogModelValue('a', ambiguous)).toBe('a');
    expect(resolveCatalogModelValue('', capabilities)).toBe('');
  });

  it('retains conflicting-ID name evidence so a saved name cannot silently select its peer', async () => {
    const entries = parseDoubaoModelCapabilitiesJson(json([
      { id: 'a', name: 'Shared' }, { id: 'a', name: 'Other' }, { id: 'b', name: 'Shared' },
    ]))!;
    const response = await buildModelChoicesResponse('doubao', {
      capabilitiesDetector: async () => entries, runtimeContext: 'doubao-conflicting-labels',
    });
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => response } as Response));
    const browserEntries = (await fetchDetectedModels('doubao'))!.modelCapabilities!;
    expect(resolveCatalogModelValue('Shared', browserEntries)).toBe('Shared');
    expect(resolveCatalogModelValue('Other', browserEntries)).toBe('a');
  });

  it.each([
    ['duplicate name-only rows', [{ name: 'Shared' }, { name: 'Shared' }]],
    ['one name-only row', [{ name: 'Shared' }]],
    ['a non-string ID', [{ id: 42, name: 'Shared' }]],
  ])('does not migrate names when %s leave the ID evidence incomplete', async (_scenario, rejected) => {
    const entries = parseDoubaoModelCapabilitiesJson(json([
      ...rejected, { id: 'b', name: 'Shared' }, { id: 'c', name: 'Other' },
    ]))!;
    const response = await buildModelChoicesResponse('doubao', {
      capabilitiesDetector: async () => entries, runtimeContext: `doubao-incomplete-name-evidence-${_scenario}`,
    });
    expect(response.models).toEqual(['b', 'c']);
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => response } as Response));
    const browserEntries = (await fetchDetectedModels('doubao'))!.modelCapabilities!;
    expect(resolveCatalogModelValue('Shared', browserEntries)).toBe('Shared');
    expect(resolveCatalogModelValue('Other', browserEntries)).toBe('Other');
    expect(resolveCatalogModelValue('b', browserEntries)).toBe('b');
    expect(catalogModelLabels(response.models, browserEntries)).toEqual({ b: 'Shared', c: 'Other' });
  });

  it('disambiguates a display name that collides with another model raw ID', () => {
    const labels = catalogModelLabels(['named-id', 'raw-id'], [
      { slug: 'named-id', displayName: 'raw-id', serviceTiers: [] },
    ]);
    expect(labels).toEqual({ 'named-id': 'raw-id (named-id)', 'raw-id': 'raw-id (raw-id)' });
  });
});

describe('Doubao per-model reasoning efforts (2.41.1 model list)', () => {
  it('parses advertised efforts and default_effort, filtering and de-duplicating', () => {
    const entries = parseDoubaoModelCapabilitiesJson(json([
      { id: 'pro', name: 'Doubao 2.1 Pro', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
      { id: 'flash', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max'], default_effort: 'low' },
      { id: 'astra', name: 'GPT 6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
      // Unknown / non-string / duplicate / out-of-vocabulary levels are dropped.
      { id: 'weird', name: 'Weird', efforts: ['low', 'ultra', 'low', 42, null, 'max'], default_effort: 'ultra' },
    ]))!;
    const bySlug = Object.fromEntries(entries.map(e => [e.slug, e]));
    expect(bySlug.pro?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(bySlug.pro?.defaultReasoningEffort).toBe('high');
    expect(bySlug.flash?.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(bySlug.flash?.defaultReasoningEffort).toBe('low');
    expect(bySlug.astra?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(bySlug.weird?.reasoningEfforts).toEqual(['low', 'max']);
    // An illegal default is omitted rather than trusted.
    expect(bySlug.weird?.defaultReasoningEffort).toBeUndefined();
  });

  it('leaves effort fields absent for older catalogs without them', () => {
    const entries = parseDoubaoModelCapabilitiesJson(json([
      { id: 'old', name: 'Old model' },
      { id: 'empty-efforts', name: 'Empty', efforts: [], default_effort: '' },
    ]))!;
    expect(entries).toEqual([
      { slug: 'old', displayName: 'Old model', serviceTiers: [] },
      { slug: 'empty-efforts', displayName: 'Empty', serviceTiers: [] },
    ]);
  });

  it('maps per-model subsets into reasoningEffortsByModel for the Dashboard', async () => {
    const entries = parseDoubaoModelCapabilitiesJson(json([
      { id: 'pro', name: 'Doubao 2.1 Pro', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
      { id: 'flash', name: 'DeepSeek Flash', efforts: ['low', 'high', 'max'], default_effort: 'low' },
      { id: 'legacy', name: 'Legacy', serviceTiers: [] },
    ]))!;
    const response = await buildModelChoicesResponse('doubao', {
      capabilitiesDetector: async () => entries,
      runtimeContext: 'doubao-efforts-fixture',
    });
    expect(response.reasoningEffortsByModel).toEqual({
      pro: ['low', 'medium', 'high'],
      flash: ['low', 'high', 'max'],
    });
    // The legacy row has no advertised levels and is absent from the map; the
    // frontend then falls back to the static full Doubao set.
    expect(response.reasoningEffortsByModel?.legacy).toBeUndefined();
  });
});

describe('model picker display and launch values', () => {
  it('distinguishes generated captions from natural names and default/custom options', () => {
    const models = ['a', 'b', 'c', 'd', 'e'];
    const names = ['Shared', 'Shared', 'Shared (a)', 'Default', 'Custom'];
    const entries = models.map((slug, index) => ({ slug, displayName: names[index]!, serviceTiers: [] }));
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(ModelPickerField, {
      value: 'a', options: models, modelLabels: catalogModelLabels(models, entries),
      onChange, includeDefault: true, dataInput: 'collisions', ariaLabel: 'Model', defaultLabel: 'Default', customLabel: 'Custom',
    })); });
    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-collisions' });
      const labels = menu.props.options.map((entry: { label: string }) => entry.label);
      expect(new Set(labels).size).toBe(labels.length);
      expect(menu.props.label).toBe(menu.props.options.find((entry: { value: string }) => entry.value === 'a').label);
      act(() => menu.props.onChange('d'));
      expect(onChange).toHaveBeenCalledWith('d');
      act(() => menu.props.onChange(''));
      expect(onChange).toHaveBeenCalledWith('');
    } finally { act(() => renderer.unmount()); }
  });

  it('distinguishes a preserved saved value from a catalog model with the same display name', async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({
      models: ['b'], source: 'live', status: 'available', profiles: [],
      modelCapabilities: [{ slug: 'b', displayName: 'Shared', nameAliasesComplete: false, serviceTiers: [] }],
    }) } as Response));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_saved_value', cliId: 'doubao', model: 'Shared' },
        sessionFallback: 'doubao', supportsModelPins: false,
        cliState: { options: [{ id: 'doubao', label: 'Doubao' }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: () => undefined,
      }));
      await Promise.resolve(); await Promise.resolve();
    });
    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-agentModel' });
      const saved = menu.props.options.find((entry: { value: string }) => entry.value === 'Shared');
      const candidate = menu.props.options.find((entry: { value: string }) => entry.value === 'b');
      expect(menu.props.value).toBe('Shared');
      expect(saved.label).not.toBe(candidate.label);
    } finally { act(() => renderer.unmount()); }
  });

  it('does not borrow the previous CLI catalog while the Doubao replacement is loading', async () => {
    let resolveReplacement!: (response: Response) => void;
    let probes = 0;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (!String(url).includes('cli-options/models')) return { ok: true, json: async () => ({ status: 'available', profiles: [] }) } as Response;
      probes++;
      if (probes === 1) return { ok: true, json: async () => ({
        models: ['foreign-id'], source: 'live',
        modelCapabilities: [{ slug: 'foreign-id', displayName: 'GPT 6.1 Sol', serviceTiers: [] }],
      }) } as Response;
      return new Promise<Response>(resolve => { resolveReplacement = resolve; });
    });
    const view = (cliId: string) => React.createElement(BotAgentSection, {
      bot: { larkAppId: 'cli_runtime_switch', cliId, model: 'GPT-6.1 Sol' },
      sessionFallback: cliId, supportsModelPins: false,
      cliState: { options: [{ id: 'codex', label: 'Codex' }, { id: 'doubao', label: 'Doubao' }],
        ttadkModelDefault: '', ttadkModelSuggestions: [] },
      patchBot: () => undefined,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(view('codex')); await Promise.resolve(); await Promise.resolve(); });
    try {
      await act(async () => { renderer.update(view('doubao')); await Promise.resolve(); });
      expect(renderer.root.findByProps({ id: 'bd-menu-agentModel' }).props.value).toBe('GPT-6.1 Sol');
      await act(async () => {
        resolveReplacement({ ok: true, json: async () => ({
          models: capabilities.map(entry => entry.slug), source: 'live', modelCapabilities: capabilities,
        }) } as Response);
        await Promise.resolve();
      });
      expect(renderer.root.findByProps({ id: 'bd-menu-agentModel' }).props.value).toBe('sol-id');
    } finally { act(() => renderer.unmount()); }
  });

  it('renders names but returns IDs when selecting, without changing custom values', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(ModelPickerField, {
      value: 'sol-id', options: capabilities.map(entry => entry.slug),
      modelLabels: catalogModelLabels(capabilities.map(entry => entry.slug), capabilities),
      onChange, dataInput: 'model-test', ariaLabel: 'Model', defaultLabel: 'Default', customLabel: 'Custom',
    })); });
    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-model-test' });
      expect(menu.props.label).toBe('GPT 6.1 Sol');
      expect(menu.props.options.slice(0, 3)).toEqual([
        { value: 'auto-id', label: 'Auto' }, { value: 'lite-id', label: '豆包 Lite' },
        { value: 'sol-id', label: 'GPT 6.1 Sol' },
      ]);
      act(() => menu.props.onChange('lite-id'));
      expect(onChange).toHaveBeenCalledWith('lite-id');
      expect(renderer.root.findByProps({ 'data-input': 'model-test' }).props.value).toBe('sol-id');
    } finally { act(() => renderer.unmount()); }
  });

  it.each([
    ['doubao', 'live', 'GPT-6.1 Sol', 'sol-id'],
    ['doubao', 'static', 'GPT-6.1 Sol', 'GPT-6.1 Sol'],
    ['doubao', 'live', 'private-model', 'private-model'],
    ['codex', 'live', 'GPT-6.1 Sol', 'GPT-6.1 Sol'],
  ])('keeps the right draft for %s / %s / %s', async (cliId, source, saved, expected) => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true, json: async () => ({ models: capabilities.map(entry => entry.slug), source,
        modelCapabilities: capabilities, status: 'available', profiles: [] }),
    } as Response));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_display_fixture', cliId, model: saved },
        sessionFallback: cliId, supportsModelPins: false,
        cliState: { options: [{ id: cliId, label: cliId }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: () => undefined,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-agentModel' });
      expect(menu.props.value).toBe(expected);
      if (expected === 'sol-id') {
        expect(menu.props.label).toBe('GPT 6.1 Sol');
        expect(menu.props.options.filter((entry: { value: string }) => entry.value === saved)).toHaveLength(0);
      }
    } finally { act(() => renderer.unmount()); }
  });
});
