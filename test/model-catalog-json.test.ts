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
  sanitizeCatalogDisplayName,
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

describe('parseDebugModelCapabilitiesJson display_name (Codex / Codex App)', () => {
  it('透传 Codex 标准模型的 display_name，slug 仍是唯一启动值', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('gpt-5.5-2026-04-24'), display_name: 'GPT-5.5' },
      { ...modelEntry('gpt-5.4-pro-2026-03-05'), display_name: 'GPT-5.4 Pro' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'gpt-5.5-2026-04-24', displayName: 'GPT-5.5', serviceTiers: [] },
      { slug: 'gpt-5.4-pro-2026-03-05', displayName: 'GPT-5.4 Pro', serviceTiers: [] },
    ]);
    // 持久化 / CLI 实参只用原始 slug，display_name 绝不进入 slug 列表。
    expect(parseDebugModelsJson(input)).toEqual([
      'gpt-5.5-2026-04-24',
      'gpt-5.4-pro-2026-03-05',
    ]);
  });

  it('为自定义 Flux UUID 模型读取人类可读 display_name', () => {
    const fluxSlug = 'flux-7f7bb751-19f8-46ff-914d-7c393e2e19bb';
    const input = REAL_SHAPE([{ ...modelEntry(fluxSlug), display_name: 'Flux 创意增强 Pro' }]);
    const caps = parseDebugModelCapabilitiesJson(input);
    expect(caps).toEqual([{ slug: fluxSlug, displayName: 'Flux 创意增强 Pro', serviceTiers: [] }]);
    expect(parseDebugModelsJson(input)).toEqual([fluxSlug]);
  });

  it('接受不含短语标记的单 token 标准名（GPT-5.5），不像 config_name 那样保守过滤', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('gpt-5.5-2026-04-24'), display_name: 'GPT-5.5' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)[0]?.displayName).toBe('GPT-5.5');
  });

  it('display_name 与 config_name 同时存在时以专用 display_name 为准', () => {
    const input = REAL_SHAPE([
      {
        ...modelEntry('route-id'),
        display_name: 'Human Display Name',
        config_name: 'AgentPlan · GPT-6.2 Sol',
      },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'route-id', displayName: 'Human Display Name', serviceTiers: [] },
    ]);
  });

  it('display_name 缺失时回退到 TraeX config_name 短语启发式（#5964 兼容）', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('flux-route-id'), config_name: ' AgentPlan · GPT-6.2 Sol ' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'flux-route-id', displayName: 'AgentPlan · GPT-6.2 Sol', serviceTiers: [] },
    ]);
  });

  it.each([
    ['字段缺失', undefined],
    ['空字符串', ''],
    ['纯空白', '   \n\t '],
    ['纯控制字符', '\u0000\u001b\u007f'],
    ['非字符串', 42],
    ['布尔值', true],
  ])('display_name 为%s时不产生 displayName（回退 slug）', (_label, value) => {
    const input = REAL_SHAPE([{ ...modelEntry('plain-slug'), display_name: value }]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'plain-slug', serviceTiers: [] },
    ]);
  });

  it('清洗后与 slug 相同则回退 slug，不把 slug 重复当显示名', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('flux-x'), display_name: '  flux-x  ' },
      { ...modelEntry('other'), display_name: 'other' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'flux-x', serviceTiers: [] },
      { slug: 'other', serviceTiers: [] },
    ]);
  });

  it('display_name 不可用时仍可回退到合规的 config_name 短语名', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('route-cn'), display_name: '   ', config_name: '智能体方案' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)[0]?.displayName).toBe('智能体方案');
  });

  it('规范化前后空白、控制字符、ANSI 转义与 Unicode 行分隔符', () => {
    expect(sanitizeCatalogDisplayName('  GPT-5.5  ')).toBe('GPT-5.5');
    expect(sanitizeCatalogDisplayName('GPT\u0000-5.6\u001b[31m Sol\u001b[0m')).toBe('GPT-5.6 Sol');
    expect(sanitizeCatalogDisplayName('Line1\u2028Line2')).toBe('Line1 Line2');
    expect(sanitizeCatalogDisplayName('A\tB\nC')).toBe('A B C');
    expect(sanitizeCatalogDisplayName('x\u0085y')).toBe('x y');
    // OSC 窗口标题：BEL 终止与 ST(ESC \\) 终止两种真实形态都要整体剥掉。
    expect(sanitizeCatalogDisplayName('\u001b]0;title\u0007GPT-6')).toBe('GPT-6');
    expect(sanitizeCatalogDisplayName('GPT-6\u001b]0;title\u001b\\')).toBe('GPT-6');
    expect(sanitizeCatalogDisplayName('\u0000\u001b')).toBe('');
    expect(sanitizeCatalogDisplayName(undefined)).toBe('');
    expect(sanitizeCatalogDisplayName(123)).toBe('');

    const input = REAL_SHAPE([
      { ...modelEntry('m-ansi'), display_name: '\u001b[32mFlash\u001b[0m Pro' },
      { ...modelEntry('m-sep'), display_name: 'A\u2029B' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'm-ansi', displayName: 'Flash Pro', serviceTiers: [] },
      { slug: 'm-sep', displayName: 'A B', serviceTiers: [] },
    ]);
  });

  it('脏 display_name 不会把控制字符写进能力对象', () => {
    const input = REAL_SHAPE([
      { ...modelEntry('dirty'), display_name: 'Bad\u0000Name\u0007' },
    ]);
    const raw = JSON.stringify(parseDebugModelCapabilitiesJson(input));
    expect(raw).not.toContain('\u0000');
    expect(raw).not.toContain('\u0007');
    expect(parseDebugModelCapabilitiesJson(input)[0]?.displayName).toBe('BadName');
  });

  it('覆盖 8-bit C1 ANSI（U+009B CSI / U+009D OSC + U+009C ST）与 Unicode 格式字符', () => {
    // R2 复审探针：C1 CSI  introducer 不能只删字节，否则留下 `31m` 中间字符。
    expect(sanitizeCatalogDisplayName('\u009b31mGPT-6\u009b0m')).toBe('GPT-6');
    expect(sanitizeCatalogDisplayName('GPT-6\u009d0;title\u009c')).toBe('GPT-6');
    expect(sanitizeCatalogDisplayName('\u009d0;title\u009cGPT-6')).toBe('GPT-6');
    // 零宽空格 / bidi 控制等 Cf 字符不得留下视觉空白标签。
    expect(sanitizeCatalogDisplayName('GPT\u200b-6')).toBe('GPT-6');
    expect(sanitizeCatalogDisplayName('\u202eFlux\u202c Pro')).toBe('Flux Pro');
    expect(sanitizeCatalogDisplayName('\u200b\u200b')).toBe('');
    expect(sanitizeCatalogDisplayName('\u200b \t')).toBe('');
    // NFC 等价字形归一：NFD 的 e+组合重音与 NFC 的 é 得到相同码点序列。
    expect(sanitizeCatalogDisplayName('e\u0301')).toBe('\u00e9');
    // 混合 OSC 引入/终止形式（7-bit 引入 + C1 ST，或 C1 OSC + 7-bit ST）。
    expect(sanitizeCatalogDisplayName('A\x1b]0;title\x9cB')).toBe('AB');
    expect(sanitizeCatalogDisplayName('A\x9d0;title\x1b\\B')).toBe('AB');

    const input = REAL_SHAPE([
      { ...modelEntry('c1'), display_name: '\u009b31mGPT-6\u009b0m' },
      { ...modelEntry('zw'), display_name: '\u200b' },
    ]);
    expect(parseDebugModelCapabilitiesJson(input)).toEqual([
      { slug: 'c1', displayName: 'GPT-6', serviceTiers: [] },
      // 纯零宽名清洗后为空 → 不产生 displayName，回退 slug。
      { slug: 'zw', serviceTiers: [] },
    ]);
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
