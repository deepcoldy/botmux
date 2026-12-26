import { describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import type { CliAdapter, CliModelDetectionOptions } from '../src/adapters/cli/types.js';
import { createDispatchModelProbe } from '../src/cli/dispatch-model-probe.js';
import { resolveDispatchLaunchSpec } from '../src/core/dispatch-launch-spec.js';
import { CLAUDE_STATIC_FALLBACK_MARKER, detectClaudeModels } from '../src/adapters/cli/claude-model-catalog.js';
import { createModelCatalog } from '../src/services/model-catalog.js';
import { QODER_STATIC_FALLBACK_MARKER } from '../src/services/qoder-model-catalog.js';

function adapter(detect: (options?: CliModelDetectionOptions) => Promise<readonly string[] | null>): CliAdapter {
  return { detectModels: detect } as CliAdapter;
}

const sourceEnv = {
  PATH: '/bin',
  BOTMUX_SESSION_ID: 'source-session',
  ANTHROPIC_BASE_URL: 'https://source-gateway.invalid',
  ANTHROPIC_AUTH_TOKEN: 'source-token',
  CLAUDE_CONFIG_DIR: '/source/profile',
};

function target(shape: Partial<BotConfig> = {}): BotConfig {
  return { larkAppId: 'cli_dispatch_target', cliId: 'claude-code', ...shape } as BotConfig;
}

async function probeModels(probe: () => Promise<{ status: string; models?: readonly string[] }>): Promise<readonly string[] | null> {
  const outcome = await probe();
  return outcome.status === 'live' ? outcome.models ?? [] : null;
}

describe('dispatch target model detector', () => {
  it('Claude wrapper 保持 fail-closed，且不调用原生 detector', async () => {
    const detect = vi.fn(async () => ['must-not-be-read']);
    const detector = createDispatchModelProbe({
      target: target({
        wrapperCli: 'aiden x claude',
        env: { ANTHROPIC_BASE_URL: 'https://target.invalid', ANTHROPIC_AUTH_TOKEN: 'target-token' },
      }),
      callerEnv: sourceEnv,
      adapter: adapter(detect),
    });
    await expect(probeModels(detector)).resolves.toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it.each([
    ['目标使用默认官方身份', {}],
    ['目标只有 base，没有可信 token', { env: { ANTHROPIC_BASE_URL: 'https://target.invalid' } }],
  ])('%s 时不借用源会话身份', async (_name, shape) => {
    const detect = vi.fn(async () => ['source-model']);
    const detector = createDispatchModelProbe({
      target: target(shape), callerEnv: sourceEnv, adapter: adapter(detect),
    });
    await expect(probeModels(detector)).resolves.toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it('显式目标 profile 可探测，但源 provider/data-root 不进入适配器', async () => {
    let seen: CliModelDetectionOptions | undefined;
    const detector = createDispatchModelProbe({
      target: target({ cliConfigDir: '/target/profile' }),
      callerEnv: sourceEnv,
      adapter: adapter(async options => {
        seen = options;
        return ['target-profile-model'];
      }),
    });
    await expect(probeModels(detector)).resolves.toEqual(['target-profile-model']);
    expect(seen?.env?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(seen?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(seen?.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(seen?.allowImplicitConfigRoot).toBe(true);
  });

  it('完整目标 overlay 只向目标端点发目标凭据，并禁止隐式宿主根', async () => {
    const calls: { url: string; authorization?: string; apiKey?: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ url, authorization: headers.authorization, apiKey: headers['x-api-key'] });
      return {
        ok: true,
        text: async () => JSON.stringify({ data: [{ id: 'target-model' }] }),
      } as Response;
    }) as unknown as typeof fetch;
    let seen: CliModelDetectionOptions | undefined;
    const detector = createDispatchModelProbe({
      target: target({ env: {
        ANTHROPIC_BASE_URL: 'https://target.example',
        ANTHROPIC_AUTH_TOKEN: 'target-token',
      } }),
      callerEnv: sourceEnv,
      adapter: adapter(options => {
        seen = options;
        return detectClaudeModels({ ...options, fetchImpl });
      }),
    });

    await expect(probeModels(detector)).resolves.toEqual(['target-model']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://target.example/v1/models',
      authorization: 'Bearer target-token',
      apiKey: 'target-token',
    });
    expect(seen?.allowImplicitConfigRoot).toBe(false);
    expect(JSON.stringify(calls)).not.toContain('source-token');
  });

  it('worker 会重定向目标数据根时，即使 overlay 完整也不从源会话探测', async () => {
    const detect = vi.fn(async () => ['must-not-be-read']);
    const detector = createDispatchModelProbe({
      target: target({ sandbox: true, env: {
        ANTHROPIC_BASE_URL: 'https://target.invalid', ANTHROPIC_AUTH_TOKEN: 'target-token',
      } }),
      callerEnv: sourceEnv,
      adapter: adapter(detect),
    });
    await expect(probeModels(detector)).resolves.toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it('其他 CLI 保留原有 dispatch 环境透传', async () => {
    let seen: CliModelDetectionOptions | undefined;
    const detector = createDispatchModelProbe({
      target: target({ cliId: 'codex' }),
      callerEnv: { ...sourceEnv, CODEX_HOME: '/caller/codex' },
      adapter: adapter(async options => {
        seen = options;
        return ['codex-model'];
      }),
      catalog: createModelCatalog(),
    });
    await expect(probeModels(detector)).resolves.toEqual(['codex-model']);
    expect(seen?.env?.CODEX_HOME).toBe('/caller/codex');
  });

  it('非 Claude CLI 经缓存模型目录探测：live 结果命中缓存，静态回退 fail-closed 且不污染缓存', async () => {
    const catalog = createModelCatalog();
    let probeCount = 0;
    let online = false;
    const qoderAdapter = {
      detectModelCapabilities: async () => {
        probeCount += 1;
        if (!online) {
          const fallback = [{ slug: 'smodel', displayName: 'Sonus', serviceTiers: [] }];
          Object.defineProperty(fallback, QODER_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
          return fallback;
        }
        return [{ slug: 'smodel', displayName: 'Sonus', serviceTiers: [] }, { slug: 'gmodel_latest', displayName: 'GLM-5.4', serviceTiers: [] }];
      },
    } as unknown as CliAdapter;

    const detector = createDispatchModelProbe({
      target: target({ larkAppId: 'cli_dispatch_qoder', cliId: 'qodercli' }),
      callerEnv: { PATH: '/bin' },
      adapter: qoderAdapter,
      catalog,
    });

    // 离线静态回退：fail-closed 返回 null，且不写缓存。
    await expect(probeModels(detector)).resolves.toBeNull();
    expect(probeCount).toBe(1);

    // 恢复在线后下一次调用重新探测，并写入缓存。
    online = true;
    await expect(probeModels(detector)).resolves.toEqual(['smodel', 'gmodel_latest']);
    expect(probeCount).toBe(2);

    // live 结果命中 10 分钟缓存，不再重复探测。
    await expect(probeModels(detector)).resolves.toEqual(['smodel', 'gmodel_latest']);
    expect(probeCount).toBe(2);
  });

  it('probe → resolveDispatchLaunchSpec 组合：区分主动跳过（放行白名单）、静态回退（拦截）、探测抛错（拦截）与 live 未命中（拦截）', async () => {
    // 1. Claude 默认官方身份 / wrapper：主动跳过探测 → unprobed → resolveDispatchLaunchSpec 放行给目标 allowedModels
    const unprobedClaude = createDispatchModelProbe({
      target: target({}),
      callerEnv: sourceEnv,
      adapter: adapter(async () => ['never-called']),
    });
    await expect(unprobedClaude()).resolves.toMatchObject({ status: 'unprobed', reason: 'claude_credential_isolation' });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'claude-opus-5', reasoningEffort: 'high' },
      target: { cliId: 'claude-code', model: 'opus' },
      detectModels: unprobedClaude,
    })).resolves.toEqual({
      ok: true,
      requested: { model: 'claude-opus-5', reasoningEffort: 'high' },
      effective: { model: 'claude-opus-5', reasoningEffort: 'high' },
    });

    // 2. Claude 显式 profile 返回静态回退 → static_fallback → fail-closed 拦截
    const fallbackClaude = createDispatchModelProbe({
      target: target({ cliConfigDir: '/target/profile' }),
      callerEnv: sourceEnv,
      adapter: adapter(async () => {
        const list = ['opus'];
        Object.defineProperty(list, CLAUDE_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
        return list;
      }),
    });
    await expect(fallbackClaude()).resolves.toEqual({ status: 'static_fallback' });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'opus' },
      target: { cliId: 'claude-code', model: 'opus' },
      detectModels: fallbackClaude,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('静态回退') });

    // 3. 非 Claude（如 Qoder）离线静态回退 → static_fallback → fail-closed 拦截（不误判为 unprobed）
    const fallbackQoder = createDispatchModelProbe({
      target: target({ larkAppId: 'cli_dispatch_qoder_fb', cliId: 'qodercli' }),
      callerEnv: { PATH: '/bin' },
      adapter: {
        detectModelCapabilities: async () => {
          const list = [{ slug: 'smodel', displayName: 'Sonus', serviceTiers: [] }];
          Object.defineProperty(list, QODER_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
          return list;
        },
      } as unknown as CliAdapter,
      catalog: createModelCatalog(),
    });
    await expect(fallbackQoder()).resolves.toEqual({ status: 'static_fallback' });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'smodel' },
      target: { cliId: 'qodercli' },
      detectModels: fallbackQoder,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('静态回退') });

    // 4. 可探测 CLI 探测抛异常 → failed → fail-closed 拦截
    const throwingAgy = createDispatchModelProbe({
      target: target({ larkAppId: 'cli_dispatch_agy_err', cliId: 'antigravity' }),
      callerEnv: { PATH: '/bin' },
      adapter: adapter(async () => { throw new Error('agy binary crashed'); }),
      catalog: createModelCatalog(),
    });
    await expect(throwingAgy()).resolves.toMatchObject({ status: 'failed' });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-high' },
      target: { cliId: 'antigravity' },
      detectModels: throwingAgy,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('探测失败') });

    // 5. live 目录成功但未命中 → 拦截
    const liveAgy = createDispatchModelProbe({
      target: target({ larkAppId: 'cli_dispatch_agy_live', cliId: 'antigravity' }),
      callerEnv: { PATH: '/bin' },
      adapter: adapter(async () => ['gemini-4-neon-high']),
      catalog: createModelCatalog(),
    });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-xhigh' },
      target: { cliId: 'antigravity' },
      detectModels: liveAgy,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('不包含 gemini-4-neon-xhigh') });
  });
});
