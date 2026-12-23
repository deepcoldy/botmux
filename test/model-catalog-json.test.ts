/**
 * parseDebugModelsJson —— traex / codex / coco 的 `debug models` JSON 目录
 * 共享解析（src/adapters/cli/model-catalog-json.ts）。
 * 三个适配器的 detectModels 都复用它，过滤/容错行为在这里统一覆盖。
 */
import { describe, it, expect } from 'vitest';
import {
  detectModelsViaExec,
  parseDebugModelCapabilitiesJson,
  parseDebugModelsJson,
} from '../src/adapters/cli/model-catalog-json.js';
import { catalogModelLabels } from '../src/dashboard/web/bot-defaults.js';

const REAL_SHAPE = (models: unknown[]) => JSON.stringify({ models });
const modelEntry = (slug: string, visibility: string = 'list') => ({
  slug,
  description: `model ${slug}`,
  visibility,
  supported_in_api: true,
});

const capabilityEntry = (slug: string, tiers: string[]) => ({
  ...modelEntry(slug),
  service_tiers: tiers.map(id => ({ id, name: id })),
});

const reasoningEntry = (slug: string, levels: string[], defaultLevel: string) => ({
  ...modelEntry(slug),
  supported_reasoning_levels: levels.map(effort => ({ effort })),
  default_reasoning_level: defaultLevel,
});

describe('parseDebugModelsJson', () => {
  it('真实 shape：两个 visibility=list 模型 → 按原顺序返回 slug', () => {
    const out = parseDebugModelsJson(
      REAL_SHAPE([modelEntry('Seed-Evolving'), modelEntry('gpt-5.5')]),
    );
    expect(out).toEqual(['Seed-Evolving', 'gpt-5.5']);
  });

  it('过滤 visibility !== "list" 的模型（hidden / 缺字段）', () => {
    const out = parseDebugModelsJson(
      REAL_SHAPE([
        modelEntry('visible-1', 'list'),
        modelEntry('secret', 'hidden'),
        modelEntry('visible-2', 'list'),
        { slug: 'no-visibility', description: 'x' },
      ]),
    );
    expect(out).toEqual(['visible-1', 'visible-2']);
  });

  it('models 为空数组 → []', () => {
    expect(parseDebugModelsJson(REAL_SHAPE([]))).toEqual([]);
  });

  it('非法 JSON → []（不抛）', () => {
    expect(parseDebugModelsJson('not json at all')).toEqual([]);
    expect(parseDebugModelsJson('{"models": [')).toEqual([]);
  });

  it('models 不是数组 / 顶层非对象 → []', () => {
    expect(parseDebugModelsJson('{"models": "nope"}')).toEqual([]);
    expect(parseDebugModelsJson('{"models": null}')).toEqual([]);
    expect(parseDebugModelsJson('null')).toEqual([]);
    expect(parseDebugModelsJson('123')).toEqual([]);
  });

  it('元素缺 slug / slug 非字符串 / 非对象元素 → 跳过非法元素，保留合法的', () => {
    // 设计选择：跳过非法元素而非整体返回 [] —— 一条坏数据不应让整个模型
    // 目录在 picker 里不可选。
    const out = parseDebugModelsJson(
      REAL_SHAPE([
        modelEntry('good-1'),
        { description: 'no slug', visibility: 'list' },
        { slug: 42, visibility: 'list' },
        { slug: '', visibility: 'list' },
        'not-an-object',
        null,
        modelEntry('good-2'),
      ]),
    );
    expect(out).toEqual(['good-1', 'good-2']);
  });
});

describe('parseDebugModelCapabilitiesJson', () => {
  it('keeps a TraeX custom model name as the label and its slug as the launch value', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('flux-route-id'), config_name: ' AgentPlan · GPT-6.2 Sol ' },
      { ...modelEntry('legacy'), config_name: ' ' },
      { ...modelEntry('hidden', 'hidden'), config_name: 'Hidden model' },
    ]);

    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'flux-route-id', displayName: 'AgentPlan · GPT-6.2 Sol', serviceTiers: [] },
      { slug: 'legacy', serviceTiers: [] },
    ]);
    expect(parseDebugModelsJson(input)).toEqual(['flux-route-id', 'legacy']);
  });

  it('keeps standard TraeX product slugs instead of replacing them with config aliases', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('GPT-6.2-Astra'), config_name: 'gpt-6.2-astra-ap' },
      { ...modelEntry('DeepSeek-V4.1-Flash-1214'), config_name: 'deepseek-v4.1-flash-1214' },
      { ...modelEntry('Seed-Code-UltraFast'), config_name: 'Doubao-Seed-Code-UltraFast' },
    ]);

    const capabilities = parseDebugModelCapabilitiesJson(input);
    expect(capabilities).toEqual([
      { slug: 'GPT-6.2-Astra', serviceTiers: [] },
      { slug: 'DeepSeek-V4.1-Flash-1214', serviceTiers: [] },
      { slug: 'Seed-Code-UltraFast', serviceTiers: [] },
    ]);
    expect(catalogModelLabels(capabilities.map(entry => entry.slug), capabilities, 'traex')).toEqual({
      'GPT-6.2-Astra': 'GPT-6.2-Astra',
      'DeepSeek-V4.1-Flash-1214': 'DeepSeek-V4.1-Flash-1214',
      'Seed-Code-UltraFast': 'Seed-Code-UltraFast',
    });
  });

  it('accepts a Chinese custom name but stays conservative for single-token names and readable slugs', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('route-cn'), config_name: '智能体方案' },
      { ...modelEntry('route-single-token'), config_name: 'AgentPlan' },
      { ...modelEntry('Readable Route'), config_name: 'AgentPlan · GPT-6.2 Sol' },
    ]);

    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'route-cn', displayName: '智能体方案', serviceTiers: [] },
      { slug: 'route-single-token', serviceTiers: [] },
      { slug: 'Readable Route', serviceTiers: [] },
    ]);
  });

  it('exposes actual context variants and their reasoning limits without leaking backend routing keys', () => {
    const result = parseDebugModelCapabilitiesJson(REAL_SHAPE([{
      ...modelEntry('gpt-6-astra'), context_window: 272000,
      business_metadata: { variants: {
        standard_key: 'private__dev', max_key: 'private__max',
        standard_context_window: 272000, max_context_window: 800000,
        max_supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
      } },
    }]));
    expect(result).toEqual([{ slug: 'gpt-6-astra', serviceTiers: [], contextWindow: 272000,
      contextVariants: [{ id: 'standard', contextWindow: 272000 },
        { id: 'max', contextWindow: 800000, reasoningEfforts: ['high', 'xhigh'] }],
      // PR #4050: per-backend-variant effort lists are part of the debug
      // capabilities contract for structured remote runners. The routing keys
      // (standard_key/max_key values) must never be copied into the result.
      backendVariants: {
        standard: { reasoningEfforts: [] },
        max: { reasoningEfforts: ['high', 'xhigh'] },
      } }]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('private__');
    expect(result[0]?.backendVariants).toEqual({
      standard: { reasoningEfforts: [] },
      max: { reasoningEfforts: ['high', 'xhigh'] },
    });
  });

  it('保留 visibility=list 模型的 service_tiers id', () => {
    const out = parseDebugModelCapabilitiesJson(REAL_SHAPE([
      capabilityEntry('gpt-6.1-sol', ['priority']),
      capabilityEntry('gpt-6-astra', ['priority', 'ultrafast']),
      { ...capabilityEntry('secret', ['priority']), visibility: 'hidden' },
      { ...modelEntry('legacy'), service_tiers: [{ name: 'bad' }, null, { id: '' }] },
    ]));
    expect(out).toEqual([
      { slug: 'gpt-6.1-sol', serviceTiers: ['priority'] },
      { slug: 'gpt-6-astra', serviceTiers: ['priority', 'ultrafast'] },
      { slug: 'legacy', serviceTiers: [] },
    ]);
  });

  it('同一次解析保留 reasoning levels，并过滤未知档位', () => {
    expect(parseDebugModelCapabilitiesJson(REAL_SHAPE([
      reasoningEntry('gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'future'], 'medium'),
    ]))).toEqual([{
      slug: 'gpt-6.1-sol',
      serviceTiers: [],
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultReasoningEffort: 'medium',
    }]);
  });
});

describe('detectModelsViaExec timeout', () => {
  it('honors a caller-supplied timeout and fails soft to null', async () => {
    // A 1s sleep cannot finish within 60ms; the helper must kill it and return null.
    const result = await detectModelsViaExec(
      '/bin/sh',
      ['-c', 'sleep 1'],
      () => ['should-not-parse'],
      undefined,
      60,
    );
    expect(result).toBeNull();
  });

  it('returns parsed models for a fast command within the timeout', async () => {
    const result = await detectModelsViaExec(
      '/bin/sh',
      ['-c', 'printf ok'],
      stdout => (stdout.trim() === 'ok' ? ['m1'] : []),
      undefined,
      5000,
    );
    expect(result).toEqual(['m1']);
  });
});
