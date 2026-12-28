import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ModelPickerField } from '../src/dashboard/web/field-controls.js';
import { TraexAutoModelEditor } from '../src/dashboard/web/traex-auto-model-editor.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('TraeX Auto preflight editor', () => {
  it('round-trips the admission fields and locks reasoning to the model maximum', () => {
    const onPreflightLoadCheck = vi.fn();
    const onOverloadThresholdPercent = vi.fn();
    const common = {
      enabled: true, trigger: 'capacity' as const, reselectPerTurn: false,
      models: ['max-model'], modelSettings: { 'max-model': { reasoningEffort: 'high' as const } },
      timeoutSeconds: '30', cooldownSeconds: '60', candidates: ['max-model'], busy: false,
      modelLabels: { 'max-model': 'AgentPlan · GPT-6.2 Sol' },
      capabilities: [{ slug: 'max-model', serviceTiers: [], reasoningEfforts: ['low', 'xhigh', 'max'] }],
      overloadThresholdPercent: '100', preflightTimeoutSeconds: '8',
      unknownLoadPolicy: 'skip' as const, allOverloadedPolicy: 'lowest_load' as const,
      onEnabled: vi.fn(), onReselectPerTurn: vi.fn(), onModels: vi.fn(), onSettings: vi.fn(),
      onTimeout: vi.fn(), onCooldown: vi.fn(), onPreflightLoadCheck,
      onOverloadThresholdPercent, onPreflightTimeoutSeconds: vi.fn(),
      onUnknownLoadPolicy: vi.fn(), onAllOverloadedPolicy: vi.fn(),
    };
    let view!: TestRenderer.ReactTestRenderer;
    act(() => { view = TestRenderer.create(createElement(TraexAutoModelEditor, {
      ...common, preflightLoadCheck: false,
    })); });
    const picker = view.root.findByType(ModelPickerField);
    expect(picker.props.value).toBe('max-model');
    expect(picker.props.modelLabels['max-model']).toBe('AgentPlan · GPT-6.2 Sol');
    expect(view.root.findByProps({ 'data-input': 'autoModelPreflightLoadCheck' }).props.checked).toBe(false);
    expect(view.root.findAllByProps({ 'data-input': 'autoModelOverloadThreshold' })).toHaveLength(0);
    act(() => view.root.findByProps({ 'data-input': 'autoModelPreflightLoadCheck' })
      .props.onChange({ currentTarget: { checked: true } }));
    expect(onPreflightLoadCheck).toHaveBeenCalledWith(true);

    act(() => { view.update(createElement(TraexAutoModelEditor, {
      ...common, preflightLoadCheck: true,
    })); });
    const effort = view.root.findByProps({ dataInput: 'autoModelEffort0' });
    expect(effort.props.value).toBe('max');
    expect(effort.props.disabled).toBe(true);
    act(() => view.root.findByProps({ 'data-input': 'autoModelOverloadThreshold' })
      .props.onChange({ currentTarget: { value: '101' } }));
    expect(onOverloadThresholdPercent).toHaveBeenCalledWith('101');
    expect(view.root.findByProps({ dataInput: 'autoModelUnknownLoadPolicy' }).props.value).toBe('skip');
    expect(view.root.findByProps({ dataInput: 'autoModelAllOverloadedPolicy' }).props.value).toBe('lowest_load');
    act(() => view.unmount());
  });

  it('offers an explicit Standard tier for a model without contextVariants but never Max', () => {
    const onSettings = vi.fn();
    const common = {
      enabled: true, trigger: 'quota' as const, reselectPerTurn: false,
      models: ['custom-ark-model'], modelSettings: { 'custom-ark-model': { reasoningEffort: 'max' as const } },
      timeoutSeconds: '30', cooldownSeconds: '60', candidates: ['custom-ark-model'], busy: false,
      capabilities: [{
        slug: 'custom-ark-model', serviceTiers: [], contextWindow: 1_048_576,
        reasoningEfforts: ['low', 'high', 'max'],
      }],
      overloadThresholdPercent: '100', preflightTimeoutSeconds: '8',
      unknownLoadPolicy: 'skip' as const, allOverloadedPolicy: 'lowest_load' as const,
      onEnabled: vi.fn(), onReselectPerTurn: vi.fn(), onModels: vi.fn(), onSettings,
      onTimeout: vi.fn(), onCooldown: vi.fn(), onPreflightLoadCheck: vi.fn(),
      onOverloadThresholdPercent: vi.fn(), onPreflightTimeoutSeconds: vi.fn(),
      onUnknownLoadPolicy: vi.fn(), onAllOverloadedPolicy: vi.fn(),
    };
    let view!: TestRenderer.ReactTestRenderer;
    act(() => {
      view = TestRenderer.create(createElement(TraexAutoModelEditor, {
        ...common, preflightLoadCheck: false,
      }));
    });
    const context = view.root.findByProps({ dataInput: 'autoModelContext0' });
    const options = context.props.options as Array<{ value: string; label: string }>;
    expect(options.map(option => option.value)).toEqual(['', 'standard']);
    expect(options[0]!.label).toContain('1.05M');
    expect(options[1]!.label).toBe('Standard');
    // Selecting Standard keeps the independent reasoning effort and persists
    // the explicit backend variant.
    act(() => context.props.onChange('standard'));
    expect(onSettings).toHaveBeenCalledWith('custom-ark-model', {
      reasoningEffort: 'max', modelBackendVariant: 'standard',
    });
    act(() => view.unmount());

    // Catalogs that do declare variants keep the full declared list unchanged.
    act(() => {
      view = TestRenderer.create(createElement(TraexAutoModelEditor, {
        ...common, preflightLoadCheck: false,
        capabilities: [{
          slug: 'custom-ark-model', serviceTiers: [], contextWindow: 200_000,
          contextVariants: [
            { id: 'standard' as const, contextWindow: 200_000 },
            { id: 'max' as const, contextWindow: 1_000_000 },
          ],
        }],
      }));
    });
    const declared = view.root.findByProps({ dataInput: 'autoModelContext0' })
      .props.options as Array<{ value: string; label: string }>;
    expect(declared.map(option => option.value)).toEqual(['', 'standard', 'max']);
    expect(declared[1]!.label).toContain('200K');
    expect(declared[2]!.label).toContain('1M');
    act(() => view.unmount());
  });
});
