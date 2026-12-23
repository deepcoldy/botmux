import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QODER_BUILTIN_MODELS,
  QODER_MODEL_CHOICES,
  QODER_REASONING_EFFORTS,
  QODER_STATIC_FALLBACK_MARKER,
  buildQoderModelCapabilities,
  buildQoderModelChoiceLabels,
  extractQoderReasoningEffortConfig,
  findQoderBuiltinModel,
  formatQoderModelDisplayName,
  isQoderReasoningEffort,
  parseQoderAcpAvailableModels,
  parseQoderListModelsOutput,
  qoderConfigDir,
  readQoderConfiguredDefaultModel,
  resolveQoderModelId,
  validateQoderReasoningEffort,
  type QoderAcpModelInfo,
} from '../src/services/qoder-models.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-qoder-models-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('QODER_REASONING_EFFORTS', () => {
  it('exposes the verified 8-value global CLI reasoning effort enum', () => {
    expect(QODER_REASONING_EFFORTS).toEqual([
      'auto',
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultracode',
    ]);
  });

  it('validates membership with isQoderReasoningEffort', () => {
    for (const effort of QODER_REASONING_EFFORTS) {
      expect(isQoderReasoningEffort(effort)).toBe(true);
    }
    expect(isQoderReasoningEffort('ultra')).toBe(false);
    expect(isQoderReasoningEffort('HIGH')).toBe(false);
    expect(isQoderReasoningEffort('')).toBe(false);
    expect(isQoderReasoningEffort(null)).toBe(false);
    expect(isQoderReasoningEffort(42)).toBe(false);
  });
});

describe('QODER_BUILTIN_MODELS & QODER_MODEL_CHOICES', () => {
  it('contains all 18 verified built-in models with unique IDs and display names', () => {
    expect(QODER_BUILTIN_MODELS).toHaveLength(18);
    expect(QODER_MODEL_CHOICES).toHaveLength(18);

    const ids = new Set(QODER_BUILTIN_MODELS.map(m => m.modelId));
    const names = new Set(QODER_BUILTIN_MODELS.map(m => m.name));
    expect(ids.size).toBe(18);
    expect(names.size).toBe(18);
    expect(QODER_MODEL_CHOICES).toEqual(QODER_BUILTIN_MODELS.map(m => m.modelId));
  });

  it('encodes empirically verified reasoning capabilities and defaults', () => {
    const ultimate = findQoderBuiltinModel('ultimate');
    expect(ultimate).toMatchObject({
      modelId: 'ultimate',
      name: 'Ultimate',
      supportsReasoning: true,
      verifiedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'xhigh',
    });

    const glm54 = findQoderBuiltinModel('GLM-5.4');
    expect(glm54).toMatchObject({
      modelId: 'gmodel_latest',
      name: 'GLM-5.4',
      supportsReasoning: true,
      verifiedReasoningEfforts: ['none', 'low', 'high', 'max'],
      defaultReasoningEffort: 'high',
    });

    for (const nonReasoningId of ['auto', 'fast', 'efficient']) {
      const model = findQoderBuiltinModel(nonReasoningId);
      expect(model?.supportsReasoning).toBe(false);
      expect(model?.verifiedReasoningEfforts).toEqual([]);
    }

    expect(findQoderBuiltinModel('smodel')?.supportsReasoning).toBe(true);
    expect(findQoderBuiltinModel('nonexistent')).toBeUndefined();
  });
});

describe('resolveQoderModelId', () => {
  it('resolves canonical modelIds and display names case-insensitively', () => {
    expect(resolveQoderModelId('gmodel_latest')).toBe('gmodel_latest');
    expect(resolveQoderModelId('GMODEL_LATEST')).toBe('gmodel_latest');
    expect(resolveQoderModelId('  qmodel_38max  ')).toBe('qmodel_38max');
    expect(resolveQoderModelId('GLM-5.4')).toBe('gmodel_latest');
    expect(resolveQoderModelId('glm-5.4')).toBe('gmodel_latest');
    expect(resolveQoderModelId('DeepSeek-V4-Pro')).toBe('dmodel');
    expect(resolveQoderModelId('deepseek-flash')).toBe('dfmodel');
    expect(resolveQoderModelId('MiniMax-M3.1-Flash')).toBe('mmodel');
    expect(resolveQoderModelId('Step-5')).toBe('jmodel');
    expect(resolveQoderModelId('Kimi-K3.1-Pro')).toBe('kmodel_latest');
    expect(resolveQoderModelId('Sonus')).toBe('smodel');
    expect(resolveQoderModelId('Cantus')).toBe('cmodel');
  });

  it('strips trailing parenthetical annotations when base matches a known model', () => {
    expect(resolveQoderModelId('Auto (default)')).toBe('auto');
    expect(resolveQoderModelId('  auto (Default)  ')).toBe('auto');
    expect(resolveQoderModelId('Auto (0.30x) (default)')).toBe('auto');
    expect(resolveQoderModelId('GLM-5.4 (recommended)')).toBe('gmodel_latest');
    expect(resolveQoderModelId('ultimate (current)')).toBe('ultimate');
  });

  it('prioritizes live ACP dynamicModels over static built-in entries', () => {
    const dynamic: QoderAcpModelInfo[] = [
      { modelId: 'gmodel_next', name: 'GLM-5.4', description: 'Upgraded GLM' },
      { modelId: 'future_x', name: 'Future-X', description: 'Reasoning · Vision' },
    ];
    expect(resolveQoderModelId('GLM-5.4', dynamic)).toBe('gmodel_next');
    expect(resolveQoderModelId('future-x', dynamic)).toBe('future_x');
    expect(resolveQoderModelId('Future-X (new)', dynamic)).toBe('future_x');
    // Built-ins still resolve as fallback when absent from dynamic list.
    expect(resolveQoderModelId('DeepSeek-V4-Pro', dynamic)).toBe('dmodel');
  });

  it('passes through unknown BYOK/custom provider model IDs untouched (trimmed)', () => {
    expect(resolveQoderModelId('openai/gpt-5')).toBe('openai/gpt-5');
    expect(resolveQoderModelId('openai/gpt-5.4')).toBe('openai/gpt-5.4');
    expect(resolveQoderModelId('MyCustomModel')).toBe('MyCustomModel');
    expect(resolveQoderModelId('  byok/claude-4 (staging)  ')).toBe('byok/claude-4 (staging)');
    expect(resolveQoderModelId('byok/claude-4 (v1) (staging)')).toBe('byok/claude-4 (v1) (staging)');
    expect(resolveQoderModelId('   ')).toBe('');

    // Adversarial whitespace-heavy input must complete in linear time (no ReDoS).
    const adversarial = `a${' '.repeat(50_000)}!`;
    expect(resolveQoderModelId(adversarial)).toBe(adversarial);
  });
});

describe('formatQoderModelDisplayName & buildQoderModelChoiceLabels', () => {
  it('formats canonical modelIds and normalized names into display names', () => {
    expect(formatQoderModelDisplayName('gmodel_latest')).toBe('GLM-5.4');
    expect(formatQoderModelDisplayName('GMODEL_LATEST')).toBe('GLM-5.4');
    expect(formatQoderModelDisplayName('glm-5.4')).toBe('GLM-5.4');
    expect(formatQoderModelDisplayName('Auto (default)')).toBe('Auto');
    expect(formatQoderModelDisplayName('dmodel')).toBe('DeepSeek-V4-Pro');
    expect(formatQoderModelDisplayName('  ')).toBe('');
  });

  it('prefers dynamic ACP display names and passes through unknown custom IDs', () => {
    const dynamic: QoderAcpModelInfo[] = [
      { modelId: 'gmodel_latest', name: 'GLM-5.4 Turbo' },
      { modelId: 'custom/r1', name: 'My Custom R1' },
    ];
    expect(formatQoderModelDisplayName('gmodel_latest', dynamic)).toBe('GLM-5.4 Turbo');
    expect(formatQoderModelDisplayName('custom/r1', dynamic)).toBe('My Custom R1');
    expect(formatQoderModelDisplayName('openrouter/o3-mini', dynamic)).toBe('openrouter/o3-mini');
  });

  it('builds picker label records with buildQoderModelChoiceLabels safely', () => {
    const labels = buildQoderModelChoiceLabels(['auto', 'gmodel_latest', 'custom/foo']);
    expect(labels).toEqual({
      auto: 'Auto',
      gmodel_latest: 'GLM-5.4',
      'custom/foo': 'custom/foo',
    });

    const withProto = buildQoderModelChoiceLabels(['__proto__', 'auto']);
    expect(Object.prototype.hasOwnProperty.call(withProto, '__proto__')).toBe(true);
    expect(withProto['__proto__']).toBe('__proto__');
    expect(withProto.auto).toBe('Auto');
  });
});

describe('extractQoderReasoningEffortConfig', () => {
  it('extracts current value and supported levels from exact ACP select configOptions wire shape', () => {
    const configOptions = [
      {
        type: 'select',
        id: 'mode',
        category: 'mode',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
      {
        type: 'select',
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'none', name: 'None' },
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ];
    expect(extractQoderReasoningEffortConfig(configOptions)).toEqual({
      current: 'high',
      supported: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('returns null when reasoning_effort is absent (non-reasoning models like fast)', () => {
    const nonReasoningUpdate = [
      {
        type: 'select',
        id: 'mode',
        category: 'mode',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ];
    expect(extractQoderReasoningEffortConfig(nonReasoningUpdate)).toBeNull();
    expect(extractQoderReasoningEffortConfig([])).toBeNull();
    expect(extractQoderReasoningEffortConfig(null)).toBeNull();
    expect(extractQoderReasoningEffortConfig(undefined)).toBeNull();
    expect(extractQoderReasoningEffortConfig({ id: 'reasoning_effort' })).toBeNull();
  });

  it('supports thought_level category fallback, grouped ACP options, deduplication, and cyclic guards', () => {
    const grouped = [
      {
        type: 'select',
        id: 'thought_level',
        category: 'thought_level',
        currentValue: ' HIGH ',
        options: [
          {
            group: 'standard',
            name: 'Standard',
            options: [
              { value: 'none', name: 'None' },
              { value: 'LOW', name: 'Low' },
            ],
          },
          {
            group: 'deep',
            name: 'Deep',
            options: [
              { value: 'high', name: 'High' },
              { value: 'high', name: 'High Duplicate' },
              { value: 'max', name: 'Max' },
            ],
          },
        ],
      },
    ];
    expect(extractQoderReasoningEffortConfig(grouped)).toEqual({
      current: 'high',
      supported: ['none', 'low', 'high', 'max'],
    });

    const withoutCurrent = [
      { id: 'reasoning_effort', options: ['low', 'high', 'low'] },
    ];
    expect(extractQoderReasoningEffortConfig(withoutCurrent)).toEqual({
      supported: ['low', 'high'],
    });

    const cyclicGroup: { group: string; options: unknown[] } = {
      group: 'loop',
      options: [{ value: 'low', name: 'Low' }],
    };
    cyclicGroup.options.push(cyclicGroup);
    expect(extractQoderReasoningEffortConfig([
      { type: 'select', id: 'reasoning_effort', options: [cyclicGroup] },
    ])).toEqual({
      supported: ['low'],
    });
  });
});

describe('validateQoderReasoningEffort', () => {
  it('validates against global Qoder CLI enum when supported is omitted', () => {
    expect(validateQoderReasoningEffort('ultracode')).toEqual({ ok: true, normalized: 'ultracode' });
    expect(validateQoderReasoningEffort('  XHIGH ')).toEqual({ ok: true, normalized: 'xhigh' });

    const invalid = validateQoderReasoningEffort('ultra');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.supported).toEqual([...QODER_REASONING_EFFORTS]);
      expect(invalid.reason).toContain('ultra');
    }

    const empty = validateQoderReasoningEffort('   ');
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.supported).toEqual([...QODER_REASONING_EFFORTS]);
    }
  });

  it('validates against model-specific supported efforts (e.g. GLM-5.4 subset)', () => {
    const glmSupported = ['none', 'low', 'high', 'max'];
    expect(validateQoderReasoningEffort('HIGH', glmSupported)).toEqual({ ok: true, normalized: 'high' });

    const rejected = validateQoderReasoningEffort('medium', glmSupported);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.supported).toEqual(glmSupported);
      expect(rejected.reason).toContain('not supported by this model');
      expect(rejected.reason).toContain('none, low, high, max');
    }
  });

  it('rejects all effort levels when supported is empty or blank (non-reasoning model)', () => {
    const result = validateQoderReasoningEffort('low', []);
    expect(result).toEqual({
      ok: false,
      reason: 'This model does not support reasoning_effort.',
      supported: [],
    });
    expect(validateQoderReasoningEffort('high', ['   ', ''])).toEqual({
      ok: false,
      reason: 'This model does not support reasoning_effort.',
      supported: [],
    });
  });

  it('allows future dynamically advertised ACP effort values', () => {
    expect(validateQoderReasoningEffort('TURBO', ['low', 'high', 'turbo'])).toEqual({
      ok: true,
      normalized: 'turbo',
    });
  });
});

describe('qoderConfigDir & readQoderConfiguredDefaultModel', () => {
  it('resolves QODER_CONFIG_DIR with ~ expansion and defaults to ~/.qoder', () => {
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '/opt/qoder-cfg' }))
      .toBe('/opt/qoder-cfg');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '~/custom-qoder' }))
      .toBe('/tmp/u/custom-qoder');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '~' }))
      .toBe('/tmp/u');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '   ' }))
      .toBe('/tmp/u/.qoder');
    expect(qoderConfigDir({ HOME: '/tmp/u' }))
      .toBe('/tmp/u/.qoder');
  });

  it('reads model.name from <configDir>/settings.json safely (including UTF-8 BOM)', () => {
    const dir = makeTempDir();
    expect(readQoderConfiguredDefaultModel(dir)).toBeUndefined();

    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: { name: 'gmodel_latest' } }));
    expect(readQoderConfiguredDefaultModel(dir)).toBe('gmodel_latest');

    writeFileSync(join(dir, 'settings.json'), `\uFEFF${JSON.stringify({ model: { name: 'ultimate' } })}`);
    expect(readQoderConfiguredDefaultModel(dir)).toBe('ultimate');

    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: { name: '  custom/my-model  ' } }));
    expect(readQoderConfiguredDefaultModel(dir)).toBe('custom/my-model');

    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: { name: '   ' } }));
    expect(readQoderConfiguredDefaultModel(dir)).toBeUndefined();

    writeFileSync(join(dir, 'settings.json'), '{broken json');
    expect(readQoderConfiguredDefaultModel(dir)).toBeUndefined();

    writeFileSync(join(dir, 'settings.json'), JSON.stringify(['not-an-object']));
    expect(readQoderConfiguredDefaultModel(dir)).toBeUndefined();

    expect(readQoderConfiguredDefaultModel('')).toBeUndefined();
  });

  it('refuses to follow symlinks (O_NOFOLLOW) and ignores FIFOs, directories, or oversized settings.json', () => {
    const dir = makeTempDir();
    const realTarget = join(dir, 'real-settings.json');
    writeFileSync(realTarget, JSON.stringify({ model: { name: 'efficient' } }));
    symlinkSync(realTarget, join(dir, 'settings.json'));
    expect(readQoderConfiguredDefaultModel(dir)).toBeUndefined();

    const dirWithSubdir = makeTempDir();
    mkdirSync(join(dirWithSubdir, 'settings.json'));
    expect(readQoderConfiguredDefaultModel(dirWithSubdir)).toBeUndefined();

    const dirWithHugeFile = makeTempDir();
    writeFileSync(
      join(dirWithHugeFile, 'settings.json'),
      JSON.stringify({ model: { name: 'efficient' }, padding: 'x'.repeat(1024 * 1024 + 16) }),
    );
    expect(readQoderConfiguredDefaultModel(dirWithHugeFile)).toBeUndefined();

    if (process.platform !== 'win32') {
      const dirWithFifo = makeTempDir();
      execFileSync('mkfifo', [join(dirWithFifo, 'settings.json')]);
      expect(readQoderConfiguredDefaultModel(dirWithFifo)).toBeUndefined();
    }
  });
});

describe('parseQoderListModelsOutput & parseQoderAcpAvailableModels', () => {
  it('parses real qodercli --list-models output into all 18 canonical modelIds', () => {
    const stdout = [
      'MODEL',
      'Auto',
      'Ultimate',
      'Fast',
      'Efficient',
      'Sonus',
      'Cantus',
      'Qwen4-Max',
      'Qwen3.8-Max',
      'Qwen3.8-Flash',
      'Step-5',
      'Kimi-K3.1-Pro',
      'Kimi-K2.8-Preview',
      'GLM-5.4',
      'GLM-5.3',
      'GLM-5.3-Flash',
      'DeepSeek-V4-Pro',
      'DeepSeek-Flash',
      'MiniMax-M3.1-Flash',
      '',
    ].join('\n');

    expect(parseQoderListModelsOutput(stdout)).toEqual([...QODER_MODEL_CHOICES]);
  });

  it('handles ANSI escapes, tabular columns, box-drawing/pipe tables, bullets, headers, errors, and BYOK custom models', () => {
    const stdout = [
      '\x1b[1mMODEL   DESCRIPTION\x1b[0m',
      '-------------------',
      '* Auto (default)   Vision · 0.30x Credit',
      '- Fast',
      '> \x1b[32mGLM-5.4\x1b[0m   Reasoning · Vision · 0.80x Credit',
      '• GLM-5.4',
      '- openai/gpt-5',
      'MyCustomModel',
      'mycustommodel',
      'model-v2',
      'Error: transient warning',
    ].join('\n');

    expect(parseQoderListModelsOutput(stdout)).toEqual([
      'auto',
      'fast',
      'gmodel_latest',
      'openai/gpt-5',
      'MyCustomModel',
      'model-v2',
    ]);

    const boxTable = [
      '┌──────────────────┬─────────────────────────────┐',
      '│ MODELS           │ DESCRIPTION                 │',
      '├──────────────────┼─────────────────────────────┤',
      '│ Auto (default)   │ Vision · 0.30x Credit       │',
      '│ \x1b[36mGLM-5.4\x1b[0m          │ Reasoning · Vision          │',
      '│ openai/gpt-5     │ Custom BYOK                 │',
      '└──────────────────┴─────────────────────────────┘',
    ].join('\n');
    expect(parseQoderListModelsOutput(boxTable)).toEqual([
      'auto',
      'gmodel_latest',
      'openai/gpt-5',
    ]);

    const pipeTable = [
      '+---------------+--------------+',
      '| MODEL         | DESCRIPTION  |',
      '| :---          | :---         |',
      '| - Efficient   | 0.00x Credit |',
      '| MyCustomModel | BYOK         |',
      '+---------------+--------------+',
    ].join('\n');
    expect(parseQoderListModelsOutput(pipeTable)).toEqual([
      'efficient',
      'MyCustomModel',
    ]);

    expect(parseQoderListModelsOutput('')).toEqual([]);
    expect(parseQoderListModelsOutput('MODEL\n---\n')).toEqual([]);
  });

  it('rejects unauthenticated and instructional prose instead of exposing it as a model', () => {
    expect(parseQoderListModelsOutput([
      'Not logged in. Run `qodercli login` to authenticate.',
      'Run `qodercli login` to continue.',
      'Please  authenticate to continue.',
      'No models available.',
    ].join('\n'))).toEqual([]);
  });

  it('safely parses ACP availableModels payloads and deduplicates case-insensitively', () => {
    const parsed = parseQoderAcpAvailableModels({
      currentModelId: 'gmodel_latest',
      availableModels: [
        { modelId: 'gmodel_latest', name: 'GLM-5.4', description: 'Reasoning · Vision' },
        { modelId: 'GMODEL_LATEST', name: 'Case Variant Duplicate' },
        { modelId: '   ', name: 'Blank' },
        { modelId: 'custom/OnlyId' },
        null,
      ],
    });
    expect(parsed).toEqual([
      { modelId: 'gmodel_latest', name: 'GLM-5.4', description: 'Reasoning · Vision' },
      { modelId: 'custom/OnlyId', name: 'custom/OnlyId' },
    ]);
    expect(parseQoderAcpAvailableModels(null)).toEqual([]);

    expect(parseQoderAcpAvailableModels([
      { modelId: 'GMODEL_LATEST', name: 'Uppercase First' },
      { modelId: 'gmodel_latest', name: 'Lowercase Duplicate' },
    ])).toEqual([
      { modelId: 'GMODEL_LATEST', name: 'Uppercase First' },
    ]);
  });
});

describe('buildQoderModelCapabilities', () => {
  it('builds static capabilities with empirically verified reasoning efforts, display names, defaults, and static-fallback marker', () => {
    const caps = buildQoderModelCapabilities();
    expect(caps).toHaveLength(18);
    expect(caps.map(c => c.slug)).toEqual([...QODER_MODEL_CHOICES]);
    expect((caps as unknown as Record<string, unknown>)[QODER_STATIC_FALLBACK_MARKER]).toBe(true);
    expect(Object.keys(caps)).not.toContain(QODER_STATIC_FALLBACK_MARKER);

    const bySlug = new Map(caps.map(c => [c.slug, c]));
    expect(bySlug.get('ultimate')).toEqual({
      slug: 'ultimate',
      displayName: 'Ultimate',
      serviceTiers: [],
      reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'xhigh',
    });
    expect(bySlug.get('gmodel_latest')).toEqual({
      slug: 'gmodel_latest',
      displayName: 'GLM-5.4',
      serviceTiers: [],
      reasoningEfforts: ['none', 'low', 'high', 'max'],
      defaultReasoningEffort: 'high',
    });
    expect(bySlug.get('smodel')).toEqual({ slug: 'smodel', displayName: 'Sonus', serviceTiers: [] });
    expect(bySlug.get('fast')).toEqual({ slug: 'fast', displayName: 'Fast', serviceTiers: [] });
    expect(bySlug.get('efficient')).toEqual({ slug: 'efficient', displayName: 'Efficient', serviceTiers: [] });
    expect(bySlug.get('auto')).toEqual({ slug: 'auto', displayName: 'Auto', serviceTiers: [] });
    expect(bySlug.get('qmodel_latest')).toEqual({ slug: 'qmodel_latest', displayName: 'Qwen4-Max', serviceTiers: [] });
  });

  it('applies dynamic ACP models and per-model effortByModel overrides (including clearing)', () => {
    const dynamicModels: QoderAcpModelInfo[] = [
      { modelId: 'ultimate', name: 'Ultimate' },
      { modelId: 'qmodel_latest', name: 'Qwen4-Max' },
      { modelId: 'fast', name: 'Fast' },
      { modelId: 'byok/o3', name: 'OpenAI o3' },
    ];
    const effortByModel = new Map<string, readonly string[]>([
      ['ultimate', ['low', 'high']], // narrows verified list; drops stale default xhigh
      ['Qwen4-Max', ['none', 'low', 'high', 'max']], // display-name key resolves to qmodel_latest
      ['fast', []],
      ['byok/o3', ['low', 'medium', 'high']],
    ]);
    const defaultEffortByModel = new Map<string, string>([
      ['Qwen4-Max', 'high'],
      ['ultimate', 'high'],
    ]);

    const caps = buildQoderModelCapabilities({
      dynamicModels,
      effortByModel,
      defaultEffortByModel,
    });
    expect((caps as unknown as Record<string, unknown>)[QODER_STATIC_FALLBACK_MARKER]).toBeUndefined();

    expect(caps).toEqual([
      {
        slug: 'ultimate',
        displayName: 'Ultimate',
        serviceTiers: [],
        reasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'qmodel_latest',
        displayName: 'Qwen4-Max',
        serviceTiers: [],
        reasoningEfforts: ['none', 'low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'fast',
        displayName: 'Fast',
        serviceTiers: [],
      },
      {
        slug: 'byok/o3',
        displayName: 'OpenAI o3',
        serviceTiers: [],
        reasoningEfforts: ['low', 'medium', 'high'],
      },
    ]);
  });

  it('clears static verified efforts when ACP effortByModel reports empty array', () => {
    const caps = buildQoderModelCapabilities({
      dynamicModels: [{ modelId: 'ultimate', name: 'Ultimate' }],
      effortByModel: new Map([['ultimate', []]]),
    });
    expect(caps).toEqual([{ slug: 'ultimate', displayName: 'Ultimate', serviceTiers: [] }]);
  });

  it('drops a dynamic default effort that is absent from the advertised effort list', () => {
    // The two maps can be observed from different ACP updates; an inconsistent
    // currentValue must never be emitted as the model default. When the model
    // has a verified static default that still fits the effective list, the
    // static fallback applies.
    const capsWithStaticFallback = buildQoderModelCapabilities({
      dynamicModels: [{ modelId: 'gmodel_latest', name: 'GLM-5.4' }],
      effortByModel: new Map([['gmodel_latest', ['none', 'low', 'high', 'max']]]),
      defaultEffortByModel: new Map([['gmodel_latest', 'ultracode']]),
    });
    expect(capsWithStaticFallback).toEqual([
      {
        slug: 'gmodel_latest',
        displayName: 'GLM-5.4',
        serviceTiers: [],
        reasoningEfforts: ['none', 'low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
    ]);

    // A reasoning model without a verified static default emits no default.
    const capsWithoutStaticDefault = buildQoderModelCapabilities({
      dynamicModels: [{ modelId: 'smodel', name: 'Sonus' }],
      effortByModel: new Map([['smodel', ['low', 'high']]]),
      defaultEffortByModel: new Map([['smodel', 'xhigh']]),
    });
    expect(capsWithoutStaticDefault).toEqual([
      { slug: 'smodel', displayName: 'Sonus', serviceTiers: [], reasoningEfforts: ['low', 'high'] },
    ]);
  });

  it('merges custom BYOK providers and configured default model from configDir/settings.json', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        model: { name: 'custom-gateway/default-model' },
        providers: [
          {
            name: 'openrouter',
            models: [
              { modelId: 'openrouter/claude-sonnet-4', name: 'Claude Sonnet 4' },
              'openrouter/gpt-5',
            ],
          },
        ],
      }),
    );

    const caps = buildQoderModelCapabilities({
      configDir: dir,
      dynamicModels: [{ modelId: 'gmodel_latest', name: 'GLM-5.4' }],
      effortByModel: new Map([['openrouter/gpt-5', ['low', 'high']]]),
    });

    expect(caps).toEqual([
      {
        slug: 'gmodel_latest',
        displayName: 'GLM-5.4',
        serviceTiers: [],
        reasoningEfforts: ['none', 'low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'openrouter/claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        serviceTiers: [],
      },
      {
        slug: 'openrouter/gpt-5',
        serviceTiers: [],
        reasoningEfforts: ['low', 'high'],
      },
      {
        slug: 'custom-gateway/default-model',
        serviceTiers: [],
      },
    ]);
  });

  it('supports object-keyed providers in settings.json without duplicating existing models', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        model: { name: 'Gateway R1' },
        providers: {
          myGateway: {
            models: {
              'my-gateway/R1': { name: 'Gateway R1' },
              'my-gateway/disabled': false,
              'my-gateway/null-model': null,
            },
          },
        },
      }),
    );

    const caps = buildQoderModelCapabilities({
      configDir: dir,
      dynamicModels: [
        { modelId: 'gmodel_latest', name: 'GLM-5.4' },
        { modelId: 'GMODEL_LATEST', name: 'GLM-5.4 Case Dup' },
      ],
      effortByModel: new Map([['Gateway R1', ['low', 'high']]]),
      defaultEffortByModel: new Map([['Gateway R1', 'high']]),
    });

    expect(caps).toEqual([
      {
        slug: 'gmodel_latest',
        displayName: 'GLM-5.4',
        serviceTiers: [],
        reasoningEfforts: ['none', 'low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'my-gateway/R1',
        displayName: 'Gateway R1',
        serviceTiers: [],
        reasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'high',
      },
    ]);
  });
});
