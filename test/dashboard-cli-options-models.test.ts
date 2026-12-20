/**
 * dashboard-cli-options-models.test.ts
 *
 * GET /api/cli-options/models 端点的最小化验证。
 *
 * 路由的可测逻辑已抽进 src/services/model-catalog.ts（400 判定谓词
 * isKnownSelectionKey + 200 响应体构造 buildModelChoicesResponse）与
 * src/dashboard/model-catalog-request.ts（按 Bot 的 runtime/env 构造探测上下文
 * modelCatalogProbeContext）。本文件按端点契约验证这三者：400 分支、200 响应
 * shape、Bot runtime 上下文。dashboard.ts 是模块级 createServer 的重型模块，
 * 路由本身的接线不在这里钉。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildModelChoicesResponse,
  isKnownSelectionKey,
} from '../src/services/model-catalog.js';
import {
  dashboardHostProbeBaseEnv,
  modelCatalogProbeContext,
  resolveDashboardProbeBotConfig,
} from '../src/dashboard/model-catalog-request.js';
import type { BotConfig } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import {
  CLI_SELECTION_ALIASES,
  resolveCliSelection,
  TTADK_MODEL_SUGGESTIONS,
} from '../src/setup/cli-selection.js';

// ─── 400 分支：路由用 isKnownSelectionKey 判定 ──────────────────────────────

describe('GET /api/cli-options/models — 400 分支（unknown_selection_key）', () => {
  it('key 缺失/空串/未知 → 拒绝', () => {
    expect(isKnownSelectionKey('')).toBe(false);
    expect(isKnownSelectionKey('   ')).toBe(false);
    expect(isKnownSelectionKey('does-not-exist')).toBe(false);
  });

  it('普通 cliId 与网关键均放行', () => {
    expect(isKnownSelectionKey('claude-code')).toBe(true);
    expect(isKnownSelectionKey('codex')).toBe(true);
    expect(isKnownSelectionKey('ttadk-x-claude')).toBe(true);
    expect(isKnownSelectionKey('aiden-x-claude')).toBe(true);
    expect(isKnownSelectionKey('aiden-x-codex')).toBe(true);
  });
});

// ─── 200 响应 shape：{ models, source, detectedAt } ─────────────────────────

describe('GET /api/cli-options/models — 200 响应 shape', () => {
  it('无 live 探测能力：models=静态候选，source=static，detectedAt 为 epoch millis', async () => {
    const body = await buildModelChoicesResponse('cursor', { now: () => 1_700_000_000_000 });
    expect(body).toEqual({
      models: expect.arrayContaining(['auto']) as unknown as string[],
      source: 'static',
      detectedAt: 1_700_000_000_000,
    });
    expect(Object.keys(body).sort()).toEqual(['detectedAt', 'models', 'source']);
    expect(typeof body.detectedAt).toBe('number');
  });

  it('TTADK Codex falls back to static suggestions when discovery fails', async () => {
    const ttadkModelsDetector = vi.fn(async () => null);
    const body = await buildModelChoicesResponse('ttadk-x-codex', {
      runtimeContext: 'ttadk-offline', ttadkModelsDetector,
    });
    expect(ttadkModelsDetector).toHaveBeenCalledExactlyOnceWith('codex', undefined);
    expect(body.models).toEqual([...TTADK_MODEL_SUGGESTIONS]);
    expect(body.source).toBe('static');
    expect(typeof body.detectedAt).toBe('number');
  });

  it.each([
    ['ttadk-x-codex', { 'gateway/new-model': ['low', 'high'] }],
    ['ttadk-x-claude', undefined],
    ['ttadk-x-opencode', undefined],
    ['ttadk-x-cursor', undefined],
  ])('%s exposes live gateway models and supported capability fields', async (key, reasoningEffortsByModel) => {
    const slug = 'gateway/new-model';
    const body = await buildModelChoicesResponse(key, {
      runtimeContext: 'ttadk-live',
      ttadkModelsDetector: async () => ({
        models: [slug],
        defaultModel: slug,
        modelCapabilities: [{ slug, displayName: 'New Gateway Model', serviceTiers: [], reasoningEfforts: ['high', 'low'] }],
      }),
    });
    expect(body.source).toBe('live');
    expect(body.models).toEqual([slug]);
    expect(body.defaultModel).toBe(slug);
    expect(body.modelCapabilities).toEqual([{ slug, displayName: 'New Gateway Model', serviceTiers: [] }]);
    expect(body.reasoningEffortsByModel).toEqual(reasoningEffortsByModel);
  });

  it('aiden-x-codex 返回 AIPROXY live 目录，不混入原生 Codex 静态模型', async () => {
    const body = await buildModelChoicesResponse('aiden-x-codex', {
      now: () => 1_700_000_000_001,
      aidenCodexDetector: async () => ['deepseek-v4-pro', 'gpt-6-astra'],
    });
    expect(body).toEqual({
      models: ['deepseek-v4-pro', 'gpt-6-astra'],
      source: 'live',
      detectedAt: 1_700_000_000_001,
    });
    expect(body.models).not.toContain('gpt-5.2');
  });

  it('live 能力目录作为可选 modelCapabilities 字段追加，不替换旧三字段', async () => {
    const body = await buildModelChoicesResponse('opencode', {
      now: () => 1_700_000_000_002,
      adapterFactory: () => ({
        detectModelCapabilities: async () => [{ slug: 'opencode-live', serviceTiers: ['priority'] }],
      } as any),
    });
    expect(body.modelCapabilities).toEqual([
      { slug: 'opencode-live', serviceTiers: ['priority'] },
    ]);
    expect(body.source).toBe('live');
    expect(body.detectedAt).toBe(1_700_000_000_002);
    expect(body.models).toContain('opencode-live');
  });

  it('Oh My Pi exposes its authenticated native catalog as model picker options', async () => {
    const body = await buildModelChoicesResponse('oh-my-pi', {
      now: () => 1_700_000_000_003,
      adapterFactory: () => ({
        detectModels: async () => ['openai/gpt-6.1-sol', 'anthropic/claude-opus-5'],
      } as any),
    });
    expect(body).toEqual({
      models: ['openai/gpt-6.1-sol', 'anthropic/claude-opus-5'],
      source: 'live',
      detectedAt: 1_700_000_000_003,
    });
  });

  it('未知 key 的响应构造也是 fail-soft（空 models + static），400 由路由在更外层拦截', async () => {
    // 注意：真实路由先经 isKnownSelectionKey 拦截返回 400，不会走到这里；
    // 这里验证 helper 自身对未知 key 不抛异常。
    const body = await buildModelChoicesResponse('does-not-exist');
    expect(body.models).toEqual([]);
    expect(body.source).toBe('static');
  });
});

describe('GET /api/cli-options/models — Bot runtime 上下文', () => {
  it('passes the Bot environment to TTADK Codex without using a custom launcher', async () => {
    const key = 'ttadk-x-codex';
    const bot = {
      larkAppId: 'ttadk_catalog_bot',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      env: { TTADK_CATALOG_TEST: 'bot-env' },
    } as BotConfig;
    const probe = modelCatalogProbeContext(key, bot, { PATH: '/system/bin' });
    expect(probe.canProbe).toBe(true);
    expect(probe.probeEnv).toMatchObject({ TTADK_CATALOG_TEST: 'bot-env' });
    expect(probe.wrapperCli).toBeUndefined();
    expect(probe.runtimeExecutable).toBeUndefined();
    const ttadkModelsDetector = vi.fn(async () => ({ models: ['gateway/bot-model'] }));
    const body = await buildModelChoicesResponse(key, {
      runtimeContext: probe.runtimeContext,
      probeEnv: probe.probeEnv,
      supportsModelDiscovery: () => false,
      ttadkModelsDetector,
    });
    expect(ttadkModelsDetector).toHaveBeenCalledExactlyOnceWith('codex', probe.probeEnv);
    expect(body).toMatchObject({ source: 'live', models: ['gateway/bot-model'] });
  });

  it('fails closed before a TTADK probe when the Bot launch shape does not match', async () => {
    const bot = {
      larkAppId: 'ttadk_catalog_shape_mismatch',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      env: { TTADK_CATALOG_TEST: 'saved-bot-env' },
    } as BotConfig;
    const probe = modelCatalogProbeContext('ttadk-x-claude', bot, {
      PATH: '/host/bin', TTADK_CATALOG_TEST: 'ambient-host-env',
    });
    expect(probe.canProbe).toBe(false);
    expect(probe.probeEnv).toBeUndefined();

    const ttadkModelsDetector = vi.fn(async () => ({ models: ['ambient-host-model'] }));
    const supportsModelDiscovery = vi.fn(() => false);
    const body = await buildModelChoicesResponse('ttadk-x-claude', {
      canProbe: probe.canProbe,
      runtimeContext: probe.runtimeContext,
      probeEnv: probe.probeEnv,
      supportsModelDiscovery,
      ttadkModelsDetector,
    });

    expect(ttadkModelsDetector).not.toHaveBeenCalled();
    expect(supportsModelDiscovery).not.toHaveBeenCalled();
    expect(body).toMatchObject({ source: 'static', models: [...TTADK_MODEL_SUGGESTIONS] });
  });

  it('每个 alias 与正式键使用相同的 Bot runtime executable、context 和 env', () => {
    for (const [alias, canonicalKey] of Object.entries(CLI_SELECTION_ALIASES)) {
      const selection = resolveCliSelection(canonicalKey);
      const bot = {
        larkAppId: `cli_alias_${alias}`,
        cliId: selection.cliId,
        ...(selection.wrapperCli ? { wrapperCli: selection.wrapperCli } : {}),
        ...(selection.cliLaunchMode ? { cliLaunchMode: selection.cliLaunchMode } : {}),
        cliPathOverride: '/bot/bin',
        env: { BOT_ONLY_SECRET: `secret-${alias}` },
      } as BotConfig;
      const baseEnv = { PATH: '/system/bin' };

      expect(modelCatalogProbeContext(alias, bot, baseEnv)).toEqual(
        modelCatalogProbeContext(canonicalKey, bot, baseEnv),
      );
    }
  });

  it.each([
    ['cjadk-x-codex', { cliId: 'codex', wrapperCli: 'cjadk codex' }],
    ['forge-x-traex', { cliId: 'traex', cliLaunchMode: 'forge-traex' }],
  ] as const)('%s 不把 Bot override 当作底层适配器 executable', (key, selection) => {
    const bot = {
      larkAppId: `cli_${key}`,
      ...selection,
      cliPathOverride: '/bot/bin',
    } as BotConfig;

    expect(modelCatalogProbeContext(key, bot, { PATH: '/system/bin' }).runtimeExecutable)
      .toBeUndefined();
  });

  it('自定义 Codex 启动器使用同一命令和环境，且禁止原生目录回退', () => {
    const bot = {
      larkAppId: 'cli_unknown_wrapper',
      cliId: 'codex',
      wrapperCli: 'ccr claude',
      cliPathOverride: '/bot/codex',
      env: { BOT_ONLY_SECRET: 'must-not-leak' },
    } as BotConfig;
    expect(modelCatalogProbeContext('codex', bot, { PATH: '/system/bin' })).toMatchObject({
      cliId: 'codex',
      runtimeExecutable: 'ccr',
      wrapperCli: 'ccr claude',
      probeEnv: { BOT_ONLY_SECRET: 'must-not-leak', PATH: '/system/bin' },
      configDir: undefined,
      canProbe: true,
      requireRuntimeCatalog: true,
    });
  });

  it('没有 Bot 时探测宿主默认 CLI', () => {
    expect(modelCatalogProbeContext('claude-code', undefined, { PATH: '/x' }).canProbe).toBe(true);
  });

  it('profile bot 带出 cliConfigDir，且参与 runtime 身份', () => {
    const bot = {
      larkAppId: 'cli_profile',
      cliId: 'claude-code',
      cliConfigDir: '/profiles/claude-api',
    } as BotConfig;
    const ctx = modelCatalogProbeContext('claude-code', bot, { PATH: '/x' });
    expect(ctx.canProbe).toBe(true);
    expect(ctx.configDir).toBe('/profiles/claude-api');
    // 不同 profile 是不同账户，缓存身份必须区分（而不是钉住路径拼接格式）。
    const other = modelCatalogProbeContext('claude-code', {
      ...bot,
      cliConfigDir: '/profiles/claude-personal',
    } as BotConfig, { PATH: '/x' });
    expect(other.runtimeContext).not.toBe(ctx.runtimeContext);
  });

  it('未知 wrapper 不探测，也不把 Bot 的 configDir 带出去', () => {
    const bot = {
      larkAppId: 'cli_unknown_wrapper',
      cliId: 'claude-code',
      wrapperCli: 'ccr claude',
      cliConfigDir: '/profiles/claude-api',
    } as BotConfig;
    const ctx = modelCatalogProbeContext('claude-code', bot, { PATH: '/x' });
    expect(ctx.canProbe).toBe(false);
    expect(ctx.configDir).toBeUndefined();
  });

  it.each([
    ['oncall sandbox', { sandbox: true }, {}],
    ['legacy read isolation', { readIsolation: true }, {}],
    ['credential-source home', { credentialsSourceDir: '/accounts/target' }, {}],
    ['env-forced sandbox', {}, { BOTMUX_SANDBOX: '1' }],
  ])('worker 会重定向 Claude 数据根时禁止借用探测根：%s', (_name, shape, baseEnv) => {
    const bot = {
      larkAppId: 'cli_redirected',
      cliId: 'claude-code',
      ...shape,
    } as BotConfig;
    expect(modelCatalogProbeContext('claude-code', bot, baseEnv).canProbe).toBe(false);
  });

  it('scratch 与其他 CLI 不因 oncall 的 Claude 重定向规则误停探测', () => {
    expect(modelCatalogProbeContext('claude-code', {
      larkAppId: 'cli_scratch', cliId: 'claude-code', sandbox: 'scratch',
    } as BotConfig, {}).canProbe).toBe(true);
    expect(modelCatalogProbeContext('codex', {
      larkAppId: 'cli_codex_sandbox', cliId: 'codex', sandbox: true,
    } as BotConfig, {}).canProbe).toBe(true);
  });

  it('保留 botmux overlay 与继承 env 的分层', () => {
    const bot = {
      larkAppId: 'cli_layered',
      cliId: 'claude-code',
      env: { ANTHROPIC_BASE_URL: 'https://from-bot' },
    } as BotConfig;
    const ctx = modelCatalogProbeContext('claude-code', bot, {
      ANTHROPIC_BASE_URL: 'https://inherited',
      ANTHROPIC_AUTH_TOKEN: 'inherited-token',
    });
    expect(ctx.probeEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://from-bot',
      ANTHROPIC_AUTH_TOKEN: 'inherited-token',
    });
    expect(ctx.probeSettingsEnv).toEqual({ ANTHROPIC_BASE_URL: 'https://from-bot' });
  });

  it('无 Bot 宿主探测：纯函数保持 R27 baseEnv 引用契约；路由边界 helper 叠入全局 sessionEnv 并过滤内部变量；不匹配的 Bot 仍不泄漏 env', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-global-probe-'));
    const prevConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    try {
      const configPath = join(root, 'config.json');
      writeFileSync(configPath, JSON.stringify({
        sessionEnv: {
          set: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_AUTH_TOKEN: 'global-tok' },
          unset: ['DROP_FROM_HOST'],
        },
      }));
      process.env.BOTMUX_GLOBAL_CONFIG_FILE = configPath;
      invalidateGlobalConfigCache();

      const baseEnv = {
        PATH: '/host/bin',
        DROP_FROM_HOST: 'stale',
        LARK_APP_SECRET: 'internal-secret',
      };

      // R27/R28 契约（test/model-catalog-settings-boundary.test.ts 钉死）：纯函数
      // 对无 Bot 探测原样带出调用方 baseEnv 引用，且不伪造 settings overlay。
      const ctx = modelCatalogProbeContext('claude-code', undefined, baseEnv);
      expect(ctx.canProbe).toBe(true);
      expect(ctx.probeEnv).toBe(baseEnv);
      expect(ctx.probeSettingsEnv).toBeUndefined();

      // #4242 的全局 sessionEnv 叠层在 Dashboard 路由边界完成：组合 env 继承
      // 宿主变量、合并全局 set、应用全局 unset，并过滤内部凭据变量。
      const hostEnv = dashboardHostProbeBaseEnv(baseEnv);
      expect(hostEnv).toMatchObject({
        PATH: '/host/bin',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080',
        ANTHROPIC_AUTH_TOKEN: 'global-tok',
      });
      expect(hostEnv).not.toHaveProperty('DROP_FROM_HOST');
      expect(hostEnv).not.toHaveProperty('LARK_APP_SECRET');

      const mismatched = modelCatalogProbeContext('claude-code', {
        larkAppId: 'cli_traex',
        larkAppSecret: 'test-secret',
        cliId: 'traex',
        env: { BOT_ONLY: 'secret' },
      } as BotConfig, { PATH: '/host/bin' });
      expect(mismatched.canProbe).toBe(false);
      expect(mismatched.probeEnv).toBeUndefined();
      expect(mismatched.probeSettingsEnv).toBeUndefined();
    } finally {
      if (prevConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = prevConfig;
      invalidateGlobalConfigCache();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('GET /api/cli-options/* — 独立 Dashboard 进程解析 Bot 配置', () => {
  it('getBot 未注册抛错时回退到 loadConfigs 读取持久化 bots.json', () => {
    const persisted = {
      larkAppId: 'cli_standalone',
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_AUTH_TOKEN: 'tok' },
    } as BotConfig;
    const resolved = resolveDashboardProbeBotConfig('cli_standalone', {
      getRegisteredBot: () => { throw new Error('Bot not registered: cli_standalone'); },
      loadConfigs: () => [persisted],
    });
    expect(resolved).toBe(persisted);
  });

  it('非 apiOnly 机器人优先取 bots.json 最新配置，避免 federation 惰性注册快照陈旧', () => {
    const staleLive = { larkAppId: 'cli_feishu', larkAppSecret: 'test-secret', cliId: 'claude-code' } as BotConfig;
    const freshDisk = {
      larkAppId: 'cli_feishu',
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_AUTH_TOKEN: 'fresh' },
    } as BotConfig;
    const resolved = resolveDashboardProbeBotConfig('cli_feishu', {
      getRegisteredBot: () => ({ config: staleLive }),
      loadConfigs: () => [freshDisk],
    });
    expect(resolved).toBe(freshDisk);
  });

  it('core-only (apiOnly) 机器人保留内存权威配置；磁盘读取失败时降级使用内存或 undefined', () => {
    const coreOnly = { larkAppId: 'local_core', larkAppSecret: '', cliId: 'claude-code', apiOnly: true } as BotConfig;
    const loadConfigs = vi.fn(() => [] as BotConfig[]);
    expect(resolveDashboardProbeBotConfig('local_core', {
      getRegisteredBot: () => ({ config: coreOnly }),
      loadConfigs,
    })).toBe(coreOnly);
    expect(loadConfigs).not.toHaveBeenCalled();

    const inMemoryOnly = { larkAppId: 'cli_mem', larkAppSecret: 'test-secret', cliId: 'claude-code' } as BotConfig;
    expect(resolveDashboardProbeBotConfig('cli_mem', {
      getRegisteredBot: () => ({ config: inMemoryOnly }),
      loadConfigs: () => { throw new Error('EACCES'); },
    })).toBe(inMemoryOnly);

    expect(resolveDashboardProbeBotConfig('cli_gone', {
      getRegisteredBot: () => { throw new Error('Bot not registered'); },
      loadConfigs: () => { throw new Error('EACCES'); },
    })).toBeUndefined();

    const getSpy = vi.fn();
    expect(resolveDashboardProbeBotConfig('   ', { getRegisteredBot: getSpy, loadConfigs })).toBeUndefined();
    expect(getSpy).not.toHaveBeenCalled();
  });
});
