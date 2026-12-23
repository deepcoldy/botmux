/**
 * Codex / Codex App 的 display_name 透传与 Dashboard 选择器契约。
 *
 * 关键边界：display_name 只用于展示；持久化配置与 CLI `--model` 永远是原始 slug。
 * 覆盖：解析 → /api/cli-options/models 响应 → 前端归一化 → 标签/重名消歧 →
 * 搜索（displayName 与 slug 都能命中）→ ModelPickerField 选项 value 仍是 slug、
 * onChange / 隐藏锚点提交原始 slug。
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDebugModelCapabilitiesJson } from '../src/adapters/cli/model-catalog-json.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import {
  catalogModelLabels,
  fetchDetectedModels,
} from '../src/dashboard/web/bot-defaults.js';
import { filterDropdownOptions } from '../src/dashboard/web/dropdown-shared.js';
import { ModelPickerField } from '../src/dashboard/web/field-controls.js';
import {
  buildDefaultModelPickerCard,
  buildSessionModelPickerCard,
  disambiguateCardModelLabels,
} from '../src/im/lark/session-model-picker.js';
import { disambiguateModelLabels } from '../src/utils/model-labels.js';
import { t } from '../src/i18n/index.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const STANDARD = [
  { slug: 'gpt-5.5-2026-04-24', display_name: 'GPT-5.5', visibility: 'list', service_tiers: [] },
  { slug: 'gpt-5.4-pro-2026-03-05', display_name: 'GPT-5.4 Pro', visibility: 'list', service_tiers: [] },
];
const FLUX_SLUG = 'flux-7f7bb751-19f8-46ff-914d-7c393e2e19bb';
const FLUX_NAME = 'Flux 创意增强 Pro';

function parseCodexCatalog(rows: unknown[]) {
  return parseDebugModelCapabilitiesJson(JSON.stringify({ models: rows }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Codex display_name through the models API', () => {
  it('把 displayName 与原始 slug 一起透传到响应，models 仍是 slug 列表', async () => {
    const capabilities = parseCodexCatalog([
      ...STANDARD,
      { slug: FLUX_SLUG, display_name: FLUX_NAME, visibility: 'list', service_tiers: [] },
    ]);
    const response = await buildModelChoicesResponse('codex', {
      capabilitiesDetector: async () => capabilities,
      runtimeContext: 'codex-display-name-fixture',
    });
    expect(response.models).toEqual([
      'gpt-5.5-2026-04-24',
      'gpt-5.4-pro-2026-03-05',
      FLUX_SLUG,
    ]);
    expect(response.modelCapabilities).toMatchObject([
      { slug: 'gpt-5.5-2026-04-24', displayName: 'GPT-5.5' },
      { slug: 'gpt-5.4-pro-2026-03-05', displayName: 'GPT-5.4 Pro' },
      { slug: FLUX_SLUG, displayName: FLUX_NAME },
    ]);
  });

  it('前端 fetchDetectedModels 归一化后保留 displayName', async () => {
    const capabilities = parseCodexCatalog(STANDARD);
    const response = await buildModelChoicesResponse('codex-app', {
      capabilitiesDetector: async () => capabilities,
      runtimeContext: 'codex-app-display-name-fixture',
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => response,
    })) as typeof fetch);
    const parsed = await fetchDetectedModels('codex-app');
    expect(parsed?.models).toEqual([
      'gpt-5.5-2026-04-24',
      'gpt-5.4-pro-2026-03-05',
    ]);
    expect(parsed?.modelCapabilities?.map(e => [e.slug, e.displayName])).toEqual([
      ['gpt-5.5-2026-04-24', 'GPT-5.5'],
      ['gpt-5.4-pro-2026-03-05', 'GPT-5.4 Pro'],
    ]);
  });
});

describe('catalogModelLabels for Codex', () => {
  it('标准模型显示人类名、Flux 自定义模型显示 display_name', () => {
    const caps = parseCodexCatalog([
      ...STANDARD,
      { slug: FLUX_SLUG, display_name: FLUX_NAME, visibility: 'list' },
    ]);
    const slugs = caps.map(c => c.slug);
    expect(catalogModelLabels(slugs, caps, 'codex')).toEqual({
      'gpt-5.5-2026-04-24': 'GPT-5.5',
      'gpt-5.4-pro-2026-03-05': 'GPT-5.4 Pro',
      [FLUX_SLUG]: FLUX_NAME,
    });
  });

  it('多个不同 slug 共享 display_name 时追加 slug 消歧，仍可区分', () => {
    const caps = parseCodexCatalog([
      { slug: 'flux-aaa', display_name: 'Flux Pro', visibility: 'list' },
      { slug: 'flux-bbb', display_name: 'Flux Pro', visibility: 'list' },
    ]);
    expect(catalogModelLabels(['flux-aaa', 'flux-bbb'], caps, 'codex')).toEqual({
      'flux-aaa': 'Flux Pro (flux-aaa)',
      'flux-bbb': 'Flux Pro (flux-bbb)',
    });
  });

  it('缺 display_name 的行自然回退为 slug', () => {
    const caps = parseCodexCatalog([{ slug: 'bare-slug', visibility: 'list' }]);
    expect(catalogModelLabels(['bare-slug'], caps, 'codex')).toEqual({
      'bare-slug': 'bare-slug',
    });
  });
});

describe('model dropdown search matches both display name and slug', () => {
  const options = [
    { value: 'gpt-5.5-2026-04-24', label: 'GPT-5.5' },
    { value: FLUX_SLUG, label: FLUX_NAME },
  ];

  it('按人类显示名（含中文子串）命中', () => {
    expect(filterDropdownOptions(options, 'gpt-5.5')).toHaveLength(1);
    expect(filterDropdownOptions(options, '创意')).toHaveLength(1);
    expect(filterDropdownOptions(options, 'Flux')).toHaveLength(1);
  });

  it('按原始 slug / UUID 片段命中', () => {
    expect(filterDropdownOptions(options, '2026-04-24')).toHaveLength(1);
    expect(filterDropdownOptions(options, '7f7bb751')).toHaveLength(1);
    expect(filterDropdownOptions(options, 'flux-')).toHaveLength(1);
  });

  it('大小写不敏感', () => {
    expect(filterDropdownOptions(options, 'GPT')).toHaveLength(1);
    expect(filterDropdownOptions(options, 'FLUX')).toHaveLength(1);
  });
});

describe('ModelPickerField Codex display contract', () => {
  it('选项文案是 display_name，但 value 与提交/隐藏锚点始终是原始 slug', () => {
    const caps = parseCodexCatalog([
      ...STANDARD,
      { slug: FLUX_SLUG, display_name: FLUX_NAME, visibility: 'list' },
    ]);
    const models = caps.map(c => c.slug);
    const labels = catalogModelLabels(models, caps, 'codex');
    const onChange = vi.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ModelPickerField, {
        value: FLUX_SLUG,
        options: models,
        modelLabels: labels,
        onChange,
        includeDefault: true,
        dataInput: 'codexModel',
        ariaLabel: '默认模型',
        defaultLabel: '跟随 CLI 默认',
        customLabel: '自定义模型…',
      }));
    });

    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-codexModel' });
      const fluxOption = (menu.props.options as Array<{ value: string; label: string }>)
        .find(o => o.value === FLUX_SLUG);
      // 下拉里看到的是人类名，不是裸 UUID。
      expect(fluxOption?.label).toBe(FLUX_NAME);
      // 但选项 value 仍是原始 slug（持久化 / --model 实参）。
      expect(fluxOption?.value).toBe(FLUX_SLUG);

      // 收起态触发器展示人类名。
      expect(menu.props.label).toBe(FLUX_NAME);

      // 隐藏锚点（表单保存读取的 data-input）持有原始 slug。
      const hidden = renderer.root.findByProps({ 'data-input': 'codexModel' });
      expect(hidden.props.value).toBe(FLUX_SLUG);

      // 选中该选项时 onChange 回传原始 slug，而非 display_name。
      act(() => menu.props.onChange(FLUX_SLUG));
      expect(onChange).toHaveBeenLastCalledWith(FLUX_SLUG);
      expect(onChange).not.toHaveBeenCalledWith(FLUX_NAME);

      // 选标准模型同样回传 dated slug。
      const standardSlug = 'gpt-5.5-2026-04-24';
      act(() => menu.props.onChange(standardSlug));
      expect(onChange).toHaveBeenLastCalledWith(standardSlug);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('重名显示名在触发器与选项中都带 slug 消歧，选中值仍为各自 slug', () => {
    const caps = parseCodexCatalog([
      { slug: 'flux-aaa', display_name: 'Flux Pro', visibility: 'list' },
      { slug: 'flux-bbb', display_name: 'Flux Pro', visibility: 'list' },
    ]);
    const labels = catalogModelLabels(['flux-aaa', 'flux-bbb'], caps, 'codex');
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ModelPickerField, {
        value: 'flux-bbb',
        options: ['flux-aaa', 'flux-bbb'],
        modelLabels: labels,
        onChange,
        dataInput: 'dupModel',
        ariaLabel: 'model',
        defaultLabel: 'default',
        customLabel: 'custom',
      }));
    });
    try {
      const menu = renderer.root.findByProps({ id: 'bd-menu-dupModel' });
      expect(menu.props.label).toBe('Flux Pro (flux-bbb)');
      const values = (menu.props.options as Array<{ value: string; label: string }>)
        .filter(o => o.value.startsWith('flux-'));
      expect(values).toEqual([
        { value: 'flux-aaa', label: 'Flux Pro (flux-aaa)' },
        { value: 'flux-bbb', label: 'Flux Pro (flux-bbb)' },
      ]);
      act(() => menu.props.onChange('flux-aaa'));
      expect(onChange).toHaveBeenLastCalledWith('flux-aaa');
    } finally {
      act(() => renderer.unmount());
    }
  });
});

describe('模型标签多轮消歧：生成的 (slug) 后缀不得与原始名二次相撞', () => {
  // 评审 R2 探针：两个同名模型 + 第三个自定义名恰好等于其中一个生成后缀。
  const COLLISION_ROWS = [
    { slug: 'flux-a', display_name: 'Flux Pro', visibility: 'list' },
    { slug: 'flux-b', display_name: 'Flux Pro', visibility: 'list' },
    { slug: 'flux-c', display_name: 'Flux Pro (flux-a)', visibility: 'list' },
  ];
  const models = COLLISION_ROWS.map(r => r.slug);
  const labels = Object.fromEntries(
    parseCodexCatalog(COLLISION_ROWS).map(c => [c.slug, c.displayName as string]),
  );

  function selectOptions(cardJson: any): Array<{ value: string; text: string }> {
    const out: Array<{ value: string; text: string }> = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.tag === 'select_static' && Array.isArray(node.options)) {
        for (const option of node.options) out.push({ value: option.value, text: option.text?.content });
      }
      for (const key of Object.keys(node)) walk(node[key]);
    };
    walk(cardJson);
    return out.filter(o => o.value.startsWith('flux-'));
  }

  it('纯函数：三个 slug 的最终文案两两不同，先到者保留首轮后缀', () => {
    expect(disambiguateCardModelLabels(models, labels)).toEqual({
      'flux-a': 'Flux Pro (flux-a)',
      'flux-b': 'Flux Pro (flux-b)',
      'flux-c': 'Flux Pro (flux-a) (flux-c)',
    });
  });

  it('Dashboard catalogModelLabels 同样保证唯一', () => {
    const caps = parseCodexCatalog(COLLISION_ROWS);
    const result = catalogModelLabels(models, caps, 'codex');
    const texts = models.map(slug => result[slug]);
    expect(new Set(texts).size).toBe(3);
    expect(result['flux-c']).toBe('Flux Pro (flux-a) (flux-c)');
  });

  it('默认模型卡真实建卡：不出现两个 value 共用同一可见文案，value 仍是 slug', () => {
    const card = JSON.parse(buildDefaultModelPickerCard(
      'cli_a96331feca385cdd', models, undefined, 'zh', 'codex',
      { cliId: 'codex' }, undefined, false, undefined, false, labels,
    ));
    const options = selectOptions(card);
    expect(options.map(o => o.value)).toEqual(models);
    expect(new Set(options.map(o => o.text)).size).toBe(3);
    expect(options).toContainEqual({ value: 'flux-a', text: 'Flux Pro (flux-a)' });
    expect(options).toContainEqual({ value: 'flux-c', text: 'Flux Pro (flux-a) (flux-c)' });
  });

  it('会话模型卡真实建卡：同样唯一且提交值为原始 slug', () => {
    // 当前选中 flux-b（不属于相撞的 a/c），避免「当前」后缀意外掩盖 a/c 文案碰撞。
    const ds = {
      larkAppId: 'cli_a96331feca385cdd',
      chatId: 'oc_review',
      activeModel: 'flux-b',
      session: { sessionId: 'sess-review', chatId: 'oc_review', cliId: 'codex', model: 'flux-b' },
    } as any;
    const card = JSON.parse(buildSessionModelPickerCard(
      ds, 'om_root', models, 'flux-b', 'zh', 'reply_model_pick',
      undefined, undefined, labels,
    ));
    const options = selectOptions(card);
    expect(options.map(o => o.value)).toEqual(models);
    expect(new Set(options.map(o => o.text)).size).toBe(3);
    const select = card.elements
      .flatMap((el: any) => el.actions ?? [])
      .find((action: any) => action.tag === 'select_static');
    // 占位符是当前选中项的消歧标签（选项文案另带「当前」后缀，故不做相等比对）。
    expect(select.placeholder?.content).toBe('Flux Pro (flux-b)');
  });

  it('会话卡：「当前」标记装饰后仍撞名时，对最终文案再消歧', () => {
    // flux-a 是当前模型，基础名 Flux Pro 加 (current) 后缀；flux-b 的原始名恰好
    // 就是 "Flux Pro (current)"，装饰后两者本会相同。
    const decoLabels = { 'flux-a': 'Flux Pro', 'flux-b': 'Flux Pro (current)' };
    const ds = {
      larkAppId: 'cli_review', chatId: 'oc_review', activeModel: 'flux-a',
      session: { sessionId: 'sess-review2', chatId: 'oc_review', cliId: 'codex', model: 'flux-a' },
    } as any;
    const card = JSON.parse(buildSessionModelPickerCard(
      ds, 'om_root', ['flux-a', 'flux-b'], 'flux-a', 'en', 'reply_model_pick',
      undefined, undefined, decoLabels,
    ));
    const options = selectOptions(card);
    expect(options.map(o => o.value)).toEqual(['flux-a', 'flux-b']);
    expect(new Set(options.map(o => o.text)).size).toBe(2);
    expect(options[0]?.text).toBe('Flux Pro (current)');
    expect(options[1]?.text).toBe('Flux Pro (current) (flux-b)');
  });

  it('默认卡：CLI 默认哨兵与真实模型同名时，真实模型追加 slug，哨兵保持干净', () => {
    const defaultText = t('card.models.cli_default', undefined, 'en');
    const card = JSON.parse(buildDefaultModelPickerCard(
      'cli_review', ['cli-default'], undefined, 'en', 'codex',
      { cliId: 'codex' }, undefined, false, undefined, false,
      { 'cli-default': defaultText },
    ));
    const select = card.elements
      .flatMap((el: any) => el.actions ?? [])
      .find((action: any) => action.tag === 'select_static');
    const texts = select.options.map((o: any) => o.text.content);
    expect(new Set(texts).size).toBe(texts.length);
    const sentinel = select.options.find((o: any) => o.value === '__unset__');
    const real = select.options.find((o: any) => o.value === 'cli-default');
    expect(sentinel.text.content).toBe(defaultText); // 首位哨兵保持原文案
    expect(real.text.content).toBe(`${defaultText} (cli-default)`);
  });

  it('消歧标签表为 null 原型，__proto__/constructor 等键成为自有键且不污染 Object.prototype', () => {
    const result = disambiguateModelLabels(['__proto__', 'constructor', 'toString'], slug => slug);
    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.hasOwn(result, 'constructor')).toBe(true);
    expect((result as Record<string, string>)['__proto__']).toBe('__proto__');
    expect((result as Record<string, string>)['constructor']).toBe('constructor');
    expect((Object.prototype as Record<string, unknown>).__reviewPolluted).toBeUndefined();
  });
});
