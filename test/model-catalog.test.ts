import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import {
  MODEL_DETECT_TTL_MS,
  buildModelChoicesResponse,
  createModelCatalog,
  detectModels,
  mergeModelChoices,
  runtimeExecutableForBotSelection,
  staticModelChoices,
} from '../src/services/model-catalog.js';
import { TTADK_MODEL_SUGGESTIONS } from '../src/setup/cli-selection.js';
import { parseAidenCodexModelsJson } from '../src/services/aiden-model-catalog.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';

/** 只带 detectModels 的最小适配器 fake（其余字段本服务不碰）。 */
function fakeAdapter(
  detect: (() => Promise<readonly string[] | null>) | undefined,
  capabilities?: () => Promise<readonly { slug: string; serviceTiers: string[] }[] | null>,
): CliAdapter {
  return {
    ...(detect ? { detectModels: detect } : {}),
    ...(capabilities ? { detectModelCapabilities: capabilities } : {}),
  } as unknown as CliAdapter;
}

describe('staticModelChoices（静态候选，shell-free）', () => {
  it('claude-code 返回非空候选且含 sonnet', () => {
    const models = staticModelChoices('claude-code');
    expect(models.length).toBeGreaterThan(0);
    expect(models).toContain('sonnet');
  });

  it('codex 返回其静态候选', () => {
    const models = staticModelChoices('codex');
    expect(models).toEqual([
      'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
    ]);
  });

  it('codex-app 与 codex 共享同一模型目录快照', () => {
    expect(staticModelChoices('codex-app')).toEqual(staticModelChoices('codex'));
  });

  it('aiden-x-codex 不回退原生 Codex 静态模型', () => {
    expect(staticModelChoices('aiden-x-codex')).toEqual([]);
  });

  it('traex returns a curated model list that includes reasoning-capable models', () => {
    const models = staticModelChoices('traex');
    expect(models).toContain('DeepSeek-V4-Pro');
    expect(models).toContain('DeepSeek-V4.1-Flash');
    expect(models).toContain('DeepSeek-V4.1-Flash-1214');
    expect(models).toContain('GLM-5.4');
    expect(models).toContain('gpt-5.5');
    expect(models).toContain('gpt-6.2-sol');
    expect(models).toContain('gpt-6.2-astra');
  });

  it('aiden-x-claude 网关键回退到底层 claude-code 候选', () => {
    // 非 ttadk 网关（aiden/cjadk）不拦截，读底层适配器的 modelChoices。
    expect(staticModelChoices('aiden-x-claude')).toContain('sonnet');
    expect(staticModelChoices('cjadk-x-claude')).toContain('sonnet');
  });

  it('ttadk-x-claude 返回 TTADK 建议列表', () => {
    expect(staticModelChoices('ttadk-x-claude')).toEqual([...TTADK_MODEL_SUGGESTIONS]);
    expect(TTADK_MODEL_SUGGESTIONS).toContain('glm-5.1');
  });

  it('ttadk-x-coco（不接受 -m）返回 []', () => {
    expect(staticModelChoices('ttadk-x-coco')).toEqual([]);
  });

  it('未知 key 返回 []', () => {
    expect(staticModelChoices('does-not-exist')).toEqual([]);
    expect(staticModelChoices('')).toEqual([]);
  });
});

describe('mergeModelChoices（权威 live / 静态兜底）', () => {
  it('live 非空时使用 runtime 权威目录并去重保序', () => {
    const { models, source } = mergeModelChoices(['a', 'b', 'a'], ['b', 'c', 'd']);
    expect(models).toEqual(['b', 'c', 'd']);
    expect(source).toBe('live');
  });

  it('live 与静态完全重叠时仍标 live（live 非空即 live）', () => {
    const { models, source } = mergeModelChoices(['a', 'b'], ['b']);
    expect(models).toEqual(['b']);
    expect(source).toBe('live');
  });

  it('live 为 null → 只保留静态，source=static', () => {
    const { models, source } = mergeModelChoices(['a', 'b'], null);
    expect(models).toEqual(['a', 'b']);
    expect(source).toBe('static');
  });

  it('live 为空数组 → 等同 null，source=static', () => {
    const { models, source } = mergeModelChoices(['a'], []);
    expect(models).toEqual(['a']);
    expect(source).toBe('static');
  });

  it('静态为空 + live 非空 → 纯 live 列表', () => {
    const { models, source } = mergeModelChoices([], ['x', 'y']);
    expect(models).toEqual(['x', 'y']);
    expect(source).toBe('live');
  });
});

describe('detectModels（live 探测，fail-soft）', () => {
  it('aiden-x-codex 使用 Aiden 专用探测器，不构造 Codex adapter', async () => {
    const catalog = createModelCatalog();
    let adapterCalls = 0;
    let aidenCalls = 0;
    const models = await catalog.detectModels('aiden-x-codex', {
      adapterFactory: () => { adapterCalls++; return fakeAdapter(async () => ['native-codex']); },
      aidenCodexDetector: async () => { aidenCalls++; return ['deepseek-v4-pro', 'gpt-6-astra']; },
    });
    expect(models).toEqual(['deepseek-v4-pro', 'gpt-6-astra']);
    expect(aidenCalls).toBe(1);
    expect(adapterCalls).toBe(0);
  });

  it('Aiden 的成功目录沿用缓存，过期后重探', async () => {
    const catalog = createModelCatalog();
    let now = 1_000;
    let calls = 0;
    const opts = {
      now: () => now,
      adapterFactory: () => { throw new Error('must not construct Codex adapter'); },
      aidenCodexDetector: async () => { calls++; return ['deepseek-v4-pro']; },
    };
    for (let i = 0; i < 2; i++) {
      expect(await catalog.detectModels('aiden-x-codex', opts)).toEqual(['deepseek-v4-pro']);
    }
    expect(calls).toBe(1);
    now += MODEL_DETECT_TTL_MS;
    expect(await catalog.detectModels('aiden-x-codex', opts)).toEqual(['deepseek-v4-pro']);
    expect(calls).toBe(2);
  });

  it('适配器无 detectModels（cursor）→ null', async () => {
    expect(await detectModels('cursor')).toBeNull();
  });

  it.each([
    ['ttadk-x-codex', 'codex', false],
    ['ttadk-x-claude', 'claude', false],
    ['ttadk-x-opencode', 'opencode', true],
    ['ttadk-x-cursor', 'cursor-cli', true],
  ] as const)('%s probes its gateway with the requested environment', async (key, tool, isolatedProbeEnv) => {
    const catalog = createModelCatalog();
    const live = {
      models: ['gateway-live'],
      modelCapabilities: [{ slug: 'gateway-live', serviceTiers: [], reasoningEfforts: ['high'] }],
    };
    const ttadkModelsDetector = vi.fn(async () => live);
    const supportsModelDiscovery = vi.fn(() => false);
    const adapterFactory = vi.fn(() => fakeAdapter(async () => ['native-model']));
    const capabilitiesDetector = vi.fn(async () => [{ slug: 'custom-launcher-model', serviceTiers: [] }]);
    const resolveExecutable = vi.fn((command: string) => command);
    const probeEnv = { PATH: '/gateway/bin', HOME: '/gateway/home' };
    expect(await catalog.detectModelCatalog(key, {
      ttadkModelsDetector, supportsModelDiscovery, adapterFactory, capabilitiesDetector,
      resolveExecutable, probeEnv, isolatedProbeEnv,
    })).toEqual(live);
    expect(ttadkModelsDetector).toHaveBeenCalledExactlyOnceWith(tool, probeEnv);
    expect(supportsModelDiscovery).not.toHaveBeenCalled();
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(capabilitiesDetector).not.toHaveBeenCalled();
    expect(resolveExecutable).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent TTADK probes and expires each tool’s cache independently', async () => {
    const catalog = createModelCatalog();
    let now = 1_000;
    const ttadkModelsDetector = vi.fn(async (tool: string) => ({ models: [`${tool}-${now}`] }));
    const opts = { now: () => now, ttadkModelsDetector };
    expect(await Promise.all([
      catalog.detectModels('ttadk-x-codex', opts),
      catalog.detectModels('ttadk-x-codex', opts),
      catalog.detectModels('ttadk-x-claude', opts),
    ])).toEqual([['codex-1000'], ['codex-1000'], ['claude-1000']]);
    expect(ttadkModelsDetector.mock.calls).toEqual([['codex', undefined], ['claude', undefined]]);

    now += 1;
    expect(await catalog.detectModels('ttadk-x-cursor', opts)).toEqual(['cursor-cli-1001']);
    now += MODEL_DETECT_TTL_MS - 1;
    expect(await catalog.detectModels('ttadk-x-codex', opts)).toEqual([`codex-${now}`]);
    expect(await catalog.detectModels('ttadk-x-cursor', opts)).toEqual(['cursor-cli-1001']);
    expect(ttadkModelsDetector).toHaveBeenCalledTimes(4);
  });

  it('does not reuse TTADK models across probe environments', async () => {
    const catalog = createModelCatalog();
    const ttadkModelsDetector = vi.fn(async (_tool: string, env?: NodeJS.ProcessEnv) => ({
      models: [env?.HOME ?? 'host'],
    }));
    const bot = { ttadkModelsDetector, runtimeContext: 'bot' };
    expect(await catalog.detectModels('ttadk-x-codex', { ...bot, probeEnv: { HOME: '/old' } })).toEqual(['/old']);
    expect(await catalog.detectModels('ttadk-x-codex', { ...bot, probeEnv: { HOME: '/new' } })).toEqual(['/new']);
    expect(ttadkModelsDetector).toHaveBeenCalledTimes(2);
  });

  it('falls back to static after a failed TTADK probe and retries the next request', async () => {
    const catalog = createModelCatalog();
    const ttadkModelsDetector = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ models: [] })
      .mockResolvedValueOnce({ models: ['gateway-recovered'] });
    const opts = { ttadkModelsDetector };
    const key = 'ttadk-x-codex';
    const failed = await catalog.detectModels(key, opts);
    expect(failed).toBeNull();
    expect(mergeModelChoices(staticModelChoices(key), failed))
      .toEqual({ models: [...TTADK_MODEL_SUGGESTIONS], source: 'static' });
    expect(await catalog.detectModels(key, opts)).toBeNull();
    expect(await catalog.detectModels(key, opts)).toEqual(['gateway-recovered']);
    expect(ttadkModelsDetector).toHaveBeenCalledTimes(3);
  });

  it('does not probe TTADK CoCo', async () => {
    const catalog = createModelCatalog();
    const ttadkModelsDetector = vi.fn(async () => ({ models: ['unexpected'] }));
    const adapterFactory = vi.fn(() => fakeAdapter(async () => ['unexpected']));
    const supportsModelDiscovery = vi.fn(() => true);
    expect(await catalog.detectModels('ttadk-x-coco', {
      ttadkModelsDetector, adapterFactory, supportsModelDiscovery,
    })).toBeNull();
    expect(ttadkModelsDetector).not.toHaveBeenCalled();
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(supportsModelDiscovery).not.toHaveBeenCalled();
  });

  it.each(['aiden-x-claude', 'cjadk-x-claude'])(
    'claude 网关 wrapper（%s）不探测：不借宿主官方目录',
    async key => {
      const catalog = createModelCatalog();
      let calls = 0;
      const models = await catalog.detectModels(key, {
        adapterFactory: () => { calls++; return fakeAdapter(async () => ['host-official-model']); },
      });
      // 网关的可选集合由网关定义，宿主机目录里的模型对它没有意义。
      expect(models).toBeNull();
      expect(calls).toBe(0);
    },
  );

  it('cjadk-x-codex 保留底层 Codex live 探测', async () => {
    const catalog = createModelCatalog();
    let calls = 0;
    const models = await catalog.detectModels('cjadk-x-codex', {
      adapterFactory: (cliId, executable) => {
        calls++;
        expect(cliId).toBe('codex');
        expect(executable).toBeUndefined();
        return fakeAdapter(async () => ['cjadk-live']);
      },
    });
    expect(models).toEqual(['cjadk-live']);
    expect(calls).toBe(1);
  });

  it('claude-code 把真实适配器接进目录层：profile 目录的缓存就是 live 结果', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-catalog-wire-'));
    try {
      const dir = join(root, 'cache', 'model-catalog');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'published-a.json'), JSON.stringify({
        surfaces: { cc: { model_selector_config: [{ models: [{ id: 'profile-only-model' }] }] } },
      }));
      const catalog = createModelCatalog();
      const models = await catalog.detectModels('claude-code', {
        adapterFactory: () => createClaudeCodeAdapter(undefined, root),
      });
      expect(models).toEqual(['profile-only-model']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Claude 的三层环境经目录服务保留 botmux overlay 优先级', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-catalog-layered-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://settings.invalid', ANTHROPIC_AUTH_TOKEN: 'settings-token' },
    }));
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'bot-gateway-model' }] }),
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    try {
      const catalog = createModelCatalog();
      const overlay = { ANTHROPIC_BASE_URL: 'http://bot.invalid' };
      const models = await catalog.detectModels('claude-code', {
        runtimeExecutable: '/virtual/claude',
        resolveExecutable: () => '/virtual/claude',
        probeEnv: overlay,
        probeSettingsEnv: overlay,
        // 与 adapterFactory 闭包的 configDir 同源（生产三个调用方均同时传
        // probeConfigDir 与工厂 configDir）；缓存身份与探测快照必须同一根。
        probeConfigDir: root,
        adapterFactory: () => createClaudeCodeAdapter('/virtual/claude', root),
      });
      expect(models).toEqual(['bot-gateway-model']);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(String(vi.mocked(fetchMock).mock.calls[0]?.[0])).toBe('http://bot.invalid/v1/models');
    } finally {
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('claude-code 读取 settings.json modelPicker 并在修改 settings.json 后失效缓存，保留带冒号模型 ID', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-catalog-picker-'));
    const settingsPath = join(root, 'settings.json');
    try {
      const dir = join(root, 'cache', 'model-catalog');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'published-a.json'), JSON.stringify({
        surfaces: { cc: { model_selector_config: [{ models: [{ id: 'claude-opus-5-5' }] }] } },
      }));
      writeFileSync(settingsPath, JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            { model: 'agent-plan:0:doubao-seed-evolving-latest-version' },
            { model: 'team-plan:62:gpt-6-2-sol' },
          ],
        },
      }));

      const catalog = createModelCatalog();
      const opts = {
        now: () => 1_700_000_000_000,
        probeConfigDir: root,
        runtimeExecutable: '/virtual/claude',
        resolveExecutable: () => '/virtual/claude',
        adapterFactory: () => createClaudeCodeAdapter('/virtual/claude', root),
      };
      expect(await catalog.detectModels('claude-code', opts)).toEqual([
        'agent-plan:0:doubao-seed-evolving-latest-version',
        'team-plan:62:gpt-6-2-sol',
      ]);

      // 修改 settings.json 后，即使仍在 TTL 内也应感知变更并重新读取
      writeFileSync(settingsPath, JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            { model: 'team-plan:62:gpt-6-2-sol' },
            { model: 'agent-plan:0:glm-5-4-261123' },
          ],
        },
      }));
      const future = new Date(Date.now() + 60_000);
      utimesSync(settingsPath, future, future);

      expect(await catalog.detectModels('claude-code', opts)).toEqual([
        'team-plan:62:gpt-6-2-sol',
        'agent-plan:0:glm-5-4-261123',
      ]);

      // Bot 配置页响应构造直接消费同一 live 目录，不截断/过滤带冒号 ID
      const response = await buildModelChoicesResponse('claude-code', {
        ...opts,
        runtimeContext: `test-picker-${root}`,
      });
      expect(response.source).toBe('live');
      expect(response.models).toEqual([
        'team-plan:62:gpt-6-2-sol',
        'agent-plan:0:glm-5-4-261123',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('在途探测期间 settings 内容变更时，并发请求不共享旧配置的 in-flight operation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-catalog-inflight-'));
    const settingsPath = join(root, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'model-a' }] },
    }));
    try {
      let resolveFirst!: (models: string[] | null) => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
      let probeCalls = 0;
      const adapterFactory = () => ({
        detectModels: () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            markFirstStarted();
            return new Promise<string[] | null>(resolve => { resolveFirst = resolve; });
          }
          return Promise.resolve(['replacement-b']);
        },
      }) as any;
      const opts = {
        now: () => 1_700_000_000_000,
        probeConfigDir: root,
        runtimeExecutable: '/virtual/claude',
        resolveExecutable: () => '/virtual/claude',
        adapterFactory,
      };
      const catalog = createModelCatalog();
      const first = catalog.detectModels('claude-code', opts);
      await firstStarted;

      // 第一次探测仍在途时修改 settings（配置身份变化），随后发起第二次请求。
      writeFileSync(settingsPath, JSON.stringify({
        modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'replacement-b' }] },
      }));
      const second = catalog.detectModels('claude-code', opts);

      resolveFirst(['model-a']);
      const [firstModels, secondModels] = await Promise.all([first, second]);
      expect(firstModels).toEqual(['model-a']);
      // 第二次请求必须按新配置独立探测，而不是加入第一次的旧 operation 共享 model-a。
      expect(secondModels).toEqual(['replacement-b']);
      expect(probeCalls).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('claude 探测把与缓存身份同源的 settings 快照传给 adapter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-catalog-snapshot-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'snap-model' }] },
    }));
    let captured: { identity?: string; picker?: { models?: string[] } } | undefined;
    const catalog = createModelCatalog();
    try {
      const models = await catalog.detectModels('claude-code', {
        probeConfigDir: root,
        runtimeExecutable: '/virtual/claude',
        resolveExecutable: () => '/virtual/claude',
        adapterFactory: () => ({
          detectModels: async (opts: { claudeSettingsSnapshot?: { identity?: string; picker?: { models?: string[] } } }) => {
            captured = opts?.claudeSettingsSnapshot;
            return ['snap-model'];
          },
        }) as any,
      });
      expect(models).toEqual(['snap-model']);
      expect(captured?.identity).toContain(root);
      expect(captured?.picker?.models).toEqual(['snap-model']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('未知 key → null', async () => {
    expect(await detectModels('does-not-exist')).toBeNull();
  });

  it('TTL 内命中缓存、过期后重新探测', async () => {
    let now = 10_000;
    const catalog = createModelCatalog();
    let calls = 0;
    const factory = () => fakeAdapter(async () => {
      calls++;
      return ['m1', 'm2'];
    });
    const opts = { now: () => now, adapterFactory: factory };

    expect(await catalog.detectModels('codex', opts)).toEqual(['m1', 'm2']);
    expect(calls).toBe(1);

    // TTL 内：直接复用缓存，不再探测
    now += MODEL_DETECT_TTL_MS - 1;
    expect(await catalog.detectModels('codex', opts)).toEqual(['m1', 'm2']);
    expect(calls).toBe(1);

    // TTL 过期：重新探测
    now += 2;
    expect(await catalog.detectModels('codex', opts)).toEqual(['m1', 'm2']);
    expect(calls).toBe(2);
  });

  it('同一 key 并发调用 in-flight 去重（只探测一次）', async () => {
    const catalog = createModelCatalog();
    let calls = 0;
    let release!: (v: readonly string[]) => void;
    const blocked = new Promise<readonly string[]>((r) => { release = r; });
    const factory = () => fakeAdapter(() => {
      calls++;
      return blocked;
    });

    const p1 = catalog.detectModels('codex', { adapterFactory: factory });
    const p2 = catalog.detectModels('codex', { adapterFactory: factory });
    // Executable discovery may now yield; overlapping requests still share
    // the catalog probe once both asynchronous lookups reach the cache.
    await vi.waitFor(() => expect(calls).toBe(1));

    release(['live-only']);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(['live-only']);
    expect(r2).toEqual(['live-only']);
    expect(calls).toBe(1);

    // 完成后 in-flight 已清理：再来一次（TTL 内）走缓存而非 in-flight
    expect(await catalog.detectModels('codex', { adapterFactory: factory })).toEqual(['live-only']);
    expect(calls).toBe(1);
  });

  it('慢速 identity 解析不会绕过失败探测的 in-flight 去重', async () => {
    const catalog = createModelCatalog();
    let calls = 0;
    let secondResolves = 0;
    let releaseProbe!: (value: null) => void;
    let releaseSecondIdentity!: (value: string) => void;
    const blocked = new Promise<null>(resolve => { releaseProbe = resolve; });
    const secondIdentity = new Promise<string>(resolve => { releaseSecondIdentity = resolve; });
    const factory = () => fakeAdapter(() => {
      calls++;
      return calls === 1 ? blocked : Promise.resolve(null);
    });
    const first = catalog.detectModels('codex', {
      runtimeExecutable: '/missing-codex',
      adapterFactory: factory,
      resolveExecutable: async () => '/missing-codex',
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = catalog.detectModels('codex', {
      runtimeExecutable: '/missing-codex',
      adapterFactory: factory,
      resolveExecutable: () => { secondResolves++; return secondIdentity; },
    });

    releaseProbe(null);
    await expect(first).resolves.toBeNull();
    releaseSecondIdentity('/missing-codex');
    await expect(second).resolves.toBeNull();
    expect(calls).toBe(1);
    expect(secondResolves).toBe(0);
  });

  it('不同路径别名解析到同一 executable 时仍共享 identity 探测', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-model-identity-'));
    try {
      const target = join(dir, 'codex');
      const alias = join(dir, 'codex-alias');
      writeFileSync(target, 'fixture');
      symlinkSync(target, alias);
      const catalog = createModelCatalog();
      let calls = 0;
      let release!: (value: readonly string[]) => void;
      const blocked = new Promise<readonly string[]>(resolve => { release = resolve; });
      const factory = () => fakeAdapter(() => { calls++; return blocked; });
      const options = (runtimeExecutable: string) => ({
        runtimeExecutable,
        adapterFactory: factory,
        resolveExecutable: async (command: string) => command,
      });
      const first = catalog.detectModels('codex', options(target));
      const second = catalog.detectModels('codex', options(alias));
      await vi.waitFor(() => expect(calls).toBe(1));
      release(['shared-model']);
      await expect(first).resolves.toEqual(['shared-model']);
      await expect(second).resolves.toEqual(['shared-model']);
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('失败不缓存：抛异常 / null / 空数组 下次都会重试', async () => {
    // 抛异常 → null，且不缓存
    const throwing = createModelCatalog();
    let throwCalls = 0;
    const throwFactory = () => fakeAdapter(async () => {
      throwCalls++;
      if (throwCalls === 1) throw new Error('boom');
      return ['recovered'];
    });
    expect(await throwing.detectModels('codex', { adapterFactory: throwFactory })).toBeNull();
    expect(throwCalls).toBe(1);
    expect(await throwing.detectModels('codex', { adapterFactory: throwFactory })).toEqual(['recovered']);
    expect(throwCalls).toBe(2);

    // null → 不缓存
    const nullCatalog = createModelCatalog();
    let nullCalls = 0;
    const nullFactory = () => fakeAdapter(async () => { nullCalls++; return null; });
    expect(await nullCatalog.detectModels('codex', { adapterFactory: nullFactory })).toBeNull();
    expect(await nullCatalog.detectModels('codex', { adapterFactory: nullFactory })).toBeNull();
    expect(nullCalls).toBe(2);

    // 空数组 → 原样返回 []，不缓存
    const emptyCatalog = createModelCatalog();
    let emptyCalls = 0;
    const emptyFactory = () => fakeAdapter(async () => { emptyCalls++; return []; });
    expect(await emptyCatalog.detectModels('codex', { adapterFactory: emptyFactory })).toEqual([]);
    expect(await emptyCatalog.detectModels('codex', { adapterFactory: emptyFactory })).toEqual([]);
    expect(emptyCalls).toBe(2);
  });

  it('适配器无 detectModels 字段 → null（注入 factory 验证）', async () => {
    const catalog = createModelCatalog();
    const factory = () => ({}) as CliAdapter;
    expect(await catalog.detectModels('codex', { adapterFactory: factory })).toBeNull();
  });

  it('适配器无目录探测能力时不解析或指纹化 executable', async () => {
    const catalog = createModelCatalog();
    let resolves = 0;
    await expect(catalog.detectModels('claude-code', {
      runtimeExecutable: 'missing-claude',
      adapterFactory: () => ({}) as CliAdapter,
      resolveExecutable: () => { resolves++; throw new Error('must not resolve'); },
    })).resolves.toBeNull();
    expect(resolves).toBe(0);
  });

  it('静态能力预检不通过时不构造适配器或解析 executable', async () => {
    const catalog = createModelCatalog();
    const adapterFactory = vi.fn(() => fakeAdapter(async () => ['must-not-probe']));
    const resolveExecutable = vi.fn(() => '/must-not-resolve');
    await expect(catalog.detectModels('claude-code', {
      supportsModelDiscovery: () => false,
      adapterFactory,
      resolveExecutable,
    })).resolves.toBeNull();
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(resolveExecutable).not.toHaveBeenCalled();
  });

  it('Bot runtime 只对三元组精确匹配的 native 选择生效', () => {
    expect(runtimeExecutableForBotSelection('codex', {
      cliId: 'codex',
      cliRuntime: { executable: '/opt/codex-app' },
      cliPathOverride: '/legacy/codex',
    })).toBe('/opt/codex-app');
    expect(runtimeExecutableForBotSelection('codex-app', {
      cliId: 'codex',
      cliRuntime: { executable: '/opt/codex-app' },
    })).toBeUndefined();
    expect(runtimeExecutableForBotSelection('cjadk-x-codex', {
      cliId: 'codex',
      wrapperCli: 'cjadk codex',
      cliPathOverride: '/legacy/codex',
    })).toBeUndefined();
    expect(runtimeExecutableForBotSelection('forge-x-traex', {
      cliId: 'traex',
      cliLaunchMode: 'forge-traex',
      cliPathOverride: '/legacy/traex',
    })).toBeUndefined();
  });

  it('未知 wrapper + cliPathOverride 不会回落成裸 cliId runtime', () => {
    expect(runtimeExecutableForBotSelection('claude-code', {
      cliId: 'claude-code',
      wrapperCli: 'ccr claude',
      cliPathOverride: '/legacy/claude',
    })).toBeUndefined();
  });

  it('可探测 runtime 的缓存按实际 executable 指纹隔离并感知原地替换', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-model-runtime-'));
    const executable = join(dir, 'codex');
    try {
      writeFileSync(executable, 'old');
      const catalog = createModelCatalog();
      let calls = 0;
      const opts = {
        runtimeExecutable: 'codex',
        resolveExecutable: () => executable,
        adapterFactory: () => fakeAdapter(async () => [`catalog-${++calls}`]),
      };
      expect(await catalog.detectModels('codex', opts)).toEqual(['catalog-1']);
      writeFileSync(executable, 'new-runtime-with-different-size');
      expect(await catalog.detectModels('codex', opts)).toEqual(['catalog-2']);
      expect(calls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detectModelCapabilities 一次探测同时服务 slug 与能力目录缓存', async () => {
    let now = 20_000;
    let calls = 0;
    const catalog = createModelCatalog();
    const factory = () => fakeAdapter(undefined, async () => {
      calls++;
      return [{ slug: 'gpt-6-astra', serviceTiers: ['priority'] }];
    });
    const opts = { now: () => now, adapterFactory: factory };

    const detected = await catalog.detectModelCatalog('codex', opts);
    expect(detected).toEqual({
      models: ['gpt-6-astra'],
      modelCapabilities: [{ slug: 'gpt-6-astra', serviceTiers: ['priority'] }],
    });
    now += MODEL_DETECT_TTL_MS - 1;
    await expect(catalog.detectModels('codex', opts)).resolves.toEqual(['gpt-6-astra']);
    await expect(catalog.detectModelCatalog('codex', opts)).resolves.toEqual(detected);
    expect(calls).toBe(1);
  });

  it('能力探测器失败时不回落到 slug-only 探测器重复执行', async () => {
    let calls = 0;
    const catalog = createModelCatalog();
    const factory = () => fakeAdapter(
      async () => {
        calls++;
        return ['fallback'];
      },
      async () => {
        calls++;
        return null;
      },
    );

    await expect(catalog.detectModelCatalog('codex', { adapterFactory: factory })).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it('同一 CLI 的不同 runtime 与环境使用独立缓存', async () => {
    let calls = 0;
    let context = 'runtime-a';
    let env: NodeJS.ProcessEnv = { PATH: '/runtime-a/bin' };
    const catalog = createModelCatalog();
    const factory = () => fakeAdapter(undefined, async probe => {
      calls++;
      expect(probe?.env).toBe(env);
      return [{ slug: `model-${calls}`, serviceTiers: ['priority'] }];
    });

    const first = await catalog.detectModelCatalog('codex', {
      adapterFactory: factory,
      runtimeContext: context,
      probeEnv: env,
    });
    context = 'runtime-b';
    env = { PATH: '/runtime-b/bin' };
    const second = await catalog.detectModelCatalog('codex', {
      adapterFactory: factory,
      runtimeContext: context,
      probeEnv: env,
    });
    context = 'runtime-a';
    env = { PATH: '/runtime-a/bin' };
    await expect(catalog.detectModelCatalog('codex', {
      adapterFactory: factory,
      runtimeContext: context,
      probeEnv: env,
    })).resolves.toEqual(first);

    expect(first?.models).toEqual(['model-1']);
    expect(second?.models).toEqual(['model-2']);
    expect(calls).toBe(2);
  });
});

describe('parseAidenCodexModelsJson', () => {
  it('extracts unique codex ids and ignores malformed or foreign entries', () => {
    expect(parseAidenCodexModelsJson(JSON.stringify({
      schema_version: 1,
      models: [
        { cli_type: 'codex', id: 'deepseek-v4-pro' },
        { cli_type: 'claudecode', id: 'claude-only' },
        { cli_type: 'codex', id: 'deepseek-v4-pro' },
        { cli_type: 'codex', id: 'gpt-6-astra' },
        { cli_type: 'codex', id: '' },
      ],
    }))).toEqual(['deepseek-v4-pro', 'gpt-6-astra']);
  });

  it('returns [] for invalid JSON or schema', () => {
    expect(parseAidenCodexModelsJson('not json')).toEqual([]);
    expect(parseAidenCodexModelsJson(JSON.stringify({ schema_version: 2, models: [] }))).toEqual([]);
  });
});

describe('buildModelChoicesResponse（端点 200 响应体构造）', () => {
  it('无 live 探测能力时：静态候选 + source=static + detectedAt', async () => {
    // cursor 无 detectModels → live=null → source=static
    const body = await buildModelChoicesResponse('cursor', { now: () => 42_000 });
    expect(body.models).toContain('auto');
    expect(body.source).toBe('static');
    expect(body.detectedAt).toBe(42_000);
  });

  it('ttadk 网关项：静态建议列表 + source=static（不探测底层 CLI）', async () => {
    const body = await buildModelChoicesResponse('ttadk-x-claude', {
      now: () => 7_000,
      ttadkModelsDetector: async () => null,
    });
    expect(body.models).toEqual([...TTADK_MODEL_SUGGESTIONS]);
    expect(body.source).toBe('static');
    expect(body.detectedAt).toBe(7_000);
  });

  it('skipRuntimeProbe=true 时对 TTADK 网关项 fail-closed，不执行外部探测', async () => {
    const catalog = createModelCatalog();
    const ttadkModelsDetector = vi.fn(async () => ({ models: ['ambient-host'] }));
    expect(await catalog.detectModels('ttadk-x-codex', {
      skipRuntimeProbe: true,
      ttadkModelsDetector,
    })).toBeNull();
    expect(ttadkModelsDetector).not.toHaveBeenCalled();
  });

  it('live 非空：只使用 live 权威目录，source=live，detectedAt 取注入时钟', async () => {
    // 用注入 factory 避免真实 shell out；key 取 mtr（本文件其它用例不在模块级
    // 单例上碰它，故单例缓存残留不影响其它断言）。
    const factory = () => fakeAdapter(async () => ['gemini-2.5-flash', 'brand-new-model']);
    const body = await buildModelChoicesResponse('mtr', { now: () => 99_000, adapterFactory: factory });
    expect(body.models).toEqual(['gemini-2.5-flash', 'brand-new-model']);
    expect(body.source).toBe('live');
    expect(body.detectedAt).toBe(99_000);
  });

  it('能力目录作为可选字段进入 live 响应，slug-only 探测不产生该字段', async () => {
    const capabilitiesFactory = () => fakeAdapter(undefined, async () => [
      { slug: 'gpt-6-astra', serviceTiers: ['priority'] },
    ]);
    const withCapabilities = await buildModelChoicesResponse('opencode', {
      now: () => 100_000,
      adapterFactory: capabilitiesFactory,
    });
    expect(withCapabilities.modelCapabilities).toEqual([
      { slug: 'gpt-6-astra', serviceTiers: ['priority'] },
    ]);

    const slugOnly = await buildModelChoicesResponse('opencode2', {
      now: () => 101_000,
      adapterFactory: () => fakeAdapter(async () => ['slug-only']),
    });
    expect(slugOnly).not.toHaveProperty('modelCapabilities');
  });

  it('仅下发与统一校验表精确一致的 reasoning levels，默认档位暂不下发', async () => {
    const body = await buildModelChoicesResponse('codex', {
      adapterFactory: () => ({
        detectModelCapabilities: async () => [{
          slug: 'gpt-6.1-sol',
          serviceTiers: ['priority'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          defaultReasoningEffort: 'medium',
        }],
      }) as CliAdapter,
    });
    expect(body.reasoningEffortsByModel).toEqual({
      'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    });
    expect(body.modelCapabilities).toEqual([
      { slug: 'gpt-6.1-sol', serviceTiers: ['priority'] },
    ]);
    expect(JSON.stringify(body)).not.toContain('defaultReasoningEffort');
  });

  it('wrapper 选择保留旧 slug 目录但不暴露未经真实 wrapper 证明的档位', async () => {
    const body = await buildModelChoicesResponse('cjadk-x-codex', {
      adapterFactory: () => fakeAdapter(undefined, async () => [
        { slug: 'gateway-model', serviceTiers: ['priority'] },
      ]),
    });
    expect(body.models).toContain('gateway-model');
    expect(body).not.toHaveProperty('modelCapabilities');
  });

  it('refreshes the TraeX catalogue within its TTL when that bot’s config changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-traex-catalog-'));
    try {
      const legacy = { slug: 'native-model', serviceTiers: [] };
      const flux = { slug: 'flux-route-id', displayName: 'AgentPlan · Seed Evolving', serviceTiers: [] };
      const detect = vi.fn().mockResolvedValueOnce([legacy]).mockResolvedValueOnce([legacy, flux]);
      const opts = {
        probeEnv: { TRAE_HOME: dir }, now: () => 10_000,
        adapterFactory: () => fakeAdapter(undefined, detect),
        resolveExecutable: async () => '/bin/true',
      };

      expect((await buildModelChoicesResponse('traex', opts)).models).toEqual([legacy.slug]);
      expect((await buildModelChoicesResponse('traex', opts)).models).toEqual([legacy.slug]);
      expect(detect).toHaveBeenCalledTimes(1);
      writeFileSync(join(dir, 'traecli.toml'), 'models = []');

      const updated = await buildModelChoicesResponse('traex', opts);
      expect(updated.models).toEqual([legacy.slug, flux.slug]);
      expect(updated.modelCapabilities).toEqual([legacy, flux]);
      expect(detect).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('atomcode 透出能力目录与推理档位，且编辑 config.toml 在缓存 TTL 内立即刷新', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-catalog-'));
    try {
      const configPath = join(dir, 'config.toml');
      writeFileSync(configPath, `
[models."AtomGit-qwen3.8-27b"]
account = "AtomGit"
model = "qwen3.8-27b"
context_window = 262144
reasoning_effort_levels = ["low", "medium", "xhigh"]
reasoning_effort = "high"
`);
      const probeEnv = { ATOMCODE_HOME: dir };
      const first = await buildModelChoicesResponse('atomcode', {
        now: () => 200_000,
        probeEnv,
        resolveExecutable: async () => '/bin/true',
      });
      expect(first.source).toBe('live');
      expect(first.models).toEqual(['AtomGit-qwen3.8-27b']);
      expect(first.reasoningEffortsByModel).toEqual({
        'AtomGit-qwen3.8-27b': ['high', 'max'],
      });
      expect(first.modelCapabilities).toEqual([
        {
          slug: 'AtomGit-qwen3.8-27b',
          serviceTiers: [],
          reasoningEfforts: ['high', 'max'],
          contextWindow: 262144,
        },
      ]);
      expect(JSON.stringify(first)).not.toContain('defaultReasoningEffort');

      // Mutate config.toml within MODEL_DETECT_TTL_MS: atomcodeConfigIdentity must bust the cache immediately.
      writeFileSync(configPath, `
[models."AtomGit-qwen3.8-27b"]
account = "AtomGit"
model = "qwen3.8-27b"
context_window = 262144

[models."AtomGit-glm5.3-flash"]
account = "AtomGit"
model = "glm5.3-flash"
context_window = 512000
`);
      const second = await buildModelChoicesResponse('atomcode', {
        now: () => 200_001,
        probeEnv,
        resolveExecutable: async () => '/bin/true',
      });
      expect(second.models).toEqual(['AtomGit-glm5.3-flash', 'AtomGit-qwen3.8-27b']);
      expect(second.modelCapabilities).toEqual([
        { slug: 'AtomGit-glm5.3-flash', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 512000 },
        { slug: 'AtomGit-qwen3.8-27b', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 262144 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('atomcode 探测期间若 config.toml 发生变化，不将新内容错误缓存到旧指纹键下', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-catalog-race-'));
    try {
      const configPath = join(dir, 'config.toml');
      writeFileSync(configPath, '[models.v1]\ncontext_window = 100000\n');
      const catalog = createModelCatalog();
      let calls = 0;
      const first = await catalog.detectModelCatalog('atomcode', {
        now: () => 300_000,
        probeEnv: { ATOMCODE_HOME: dir },
        resolveExecutable: async () => '/bin/true',
        adapterFactory: () => fakeAdapter(undefined, async () => {
          calls++;
          if (calls === 1) {
            writeFileSync(configPath, '[models.v1]\ncontext_window = 100000\n[models.v2]\ncontext_window = 200000\n');
          }
          return [{ slug: calls === 1 ? 'v1' : 'v2', serviceTiers: [] }];
        }),
      });
      expect(first?.models).toEqual(['v1']);

      // Subsequent read sees v2 immediately (and re-probes because v2 has a fresh configIdentity).
      const second = await catalog.detectModelCatalog('atomcode', {
        now: () => 300_001,
        probeEnv: { ATOMCODE_HOME: dir },
        resolveExecutable: async () => '/bin/true',
        adapterFactory: () => fakeAdapter(undefined, async () => {
          calls++;
          return [{ slug: 'v2', serviceTiers: [] }];
        }),
      });
      expect(second?.models).toEqual(['v2']);
      expect(calls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
