/**
 * PR #4370 R4 回归：Claude settings 缓存边界的两个调用顺序/代际问题。
 *
 * 这两个用例需要拦截 node:fs 的 readFileSync 来观测配置读取次数与在两次
 * 读取之间替换 settings 代际，因此使用 vi.mock + importOriginal（Bun 测试
 * 运行器按 bun-leg-selectors 把本文件 deferred 到 Vitest；CI 的 Vitest
 * 分片运行本文件）。
 */
import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildModelChoicesResponse, createModelCatalog, detectModelCatalog } from '../src/services/model-catalog.js';
import { CLAUDE_STATIC_FALLBACK_MARKER, detectClaudeModels, readClaudeReplaceCatalogue, readClaudeSettingsSnapshot } from '../src/adapters/cli/claude-model-catalog.js';
import { authorizeClaudeModelWrite, freshClaudeStrictModels } from '../src/services/claude-replace-policy.js';
import { modelCatalogProbeContext } from '../src/dashboard/model-catalog-request.js';

const fsState = vi.hoisted(() => ({
  realReadFileSync: ((..._args: unknown[]) => undefined) as (...args: any[]) => any,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsState.realReadFileSync = actual.readFileSync as (...args: any[]) => any;
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { readFileSync as mockedReadFileSync } from 'node:fs';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'botmux-r4-boundary-'));
}

describe('Claude settings 缓存边界（R4）', () => {
  afterEach(() => {
    vi.mocked(mockedReadFileSync).mockImplementation(fsState.realReadFileSync);
    vi.mocked(mockedReadFileSync).mockClear();
  });

  it('supportsModelDiscovery 禁探时在任何配置读取前返回 null，不触碰 settings.json', async () => {
    vi.mocked(mockedReadFileSync).mockClear();
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'should-not-read' }] },
    }));
    try {
      const catalog = createModelCatalog();
      const models = await catalog.detectModels('claude-code', {
        probeConfigDir: root,
        supportsModelDiscovery: () => false,
        adapterFactory: () => { throw new Error('禁探时不得构造 adapter'); },
      });
      expect(models).toBeNull();
      const settingsReads = vi.mocked(mockedReadFileSync).mock.calls
        .filter(([path]) => String(path).endsWith('settings.json')).length;
      expect(settingsReads).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('一次探测内 picker 与 endpoint env 来自同一 settings 快照，读取间替换配置不混合代际', async () => {
    vi.mocked(mockedReadFileSync).mockClear();
    const root = tempRoot();
    const settingsPath = join(root, 'settings.json');
    const gen1 = JSON.stringify({
      modelPicker: { options: [{ model: 'model-a' }] },
      env: { ANTHROPIC_BASE_URL: 'http://gw-a.example', ANTHROPIC_AUTH_TOKEN: 'tok-a' },
    });
    const gen2 = JSON.stringify({
      modelPicker: { options: [{ model: 'model-b' }] },
      env: { ANTHROPIC_BASE_URL: 'http://gw-b.example', ANTHROPIC_AUTH_TOKEN: 'tok-b' },
    });
    writeFileSync(settingsPath, gen1);

    let settingsReads = 0;
    vi.mocked(mockedReadFileSync).mockImplementation((((path: unknown, ...rest: unknown[]) => {
      if (String(path) === settingsPath) {
        settingsReads += 1;
        // 旧实现分次读取 settings：第二次（env 块）读取时换成第二代内容，
        // 模拟两次读取之间配置被替换；单快照实现只读一次，此分支不会触发。
        if (settingsReads === 2) return gen2;
      }
      return fsState.realReadFileSync(path, ...rest);
    }) as any));

    const fetchImpl = vi.fn(async (url: unknown) => ({
      ok: true,
      text: async () => JSON.stringify({
        data: [{ id: String(url).includes('gw-b') ? 'endpoint-b' : 'endpoint-a' }],
      }),
    })) as unknown as typeof fetch;

    try {
      const models = await detectClaudeModels({ configDir: root, fetchImpl });
      // 一致的第一代快照：旧 picker(model-a) 必须与第一代网关的 endpoint-a 合并，
      // 不能拼出旧 picker + 新网关(endpoint-b) 的混合代际。
      expect(models).toEqual(['model-a', 'endpoint-a']);
      expect(settingsReads).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detectClaudeModels 使用上层注入的同一 settings 快照，不按磁盘当前代际重读', async () => {
    const diskRoot = tempRoot();
    writeFileSync(join(diskRoot, 'settings.json'), JSON.stringify({
      modelPicker: { options: [{ model: 'model-b' }] },
      env: { ANTHROPIC_BASE_URL: 'http://gw-b.example', ANTHROPIC_AUTH_TOKEN: 'tok-b' },
    }));
    const snapRoot = tempRoot();
    writeFileSync(join(snapRoot, 'settings.json'), JSON.stringify({
      modelPicker: { options: [{ model: 'model-a' }] },
      env: { ANTHROPIC_BASE_URL: 'http://gw-a.example', ANTHROPIC_AUTH_TOKEN: 'tok-a' },
    }));
    const injected = readClaudeSettingsSnapshot(snapRoot);
    const fetchImpl = vi.fn(async (url: unknown) => ({
      ok: true,
      text: async () => JSON.stringify({
        data: [{ id: String(url).includes('gw-b') ? 'endpoint-b' : 'endpoint-a' }],
      }),
    })) as unknown as typeof fetch;
    try {
      const models = await detectClaudeModels({
        configDir: diskRoot,
        fetchImpl,
        claudeSettingsSnapshot: injected,
      } as Parameters<typeof detectClaudeModels>[0]);
      // 结果必须跟随注入的第一代快照（model-a + gw-a），而不是磁盘上的第二代 B。
      expect(models).toEqual(['model-a', 'endpoint-a']);
      expect(injected.identity).toContain(snapRoot);
    } finally {
      rmSync(diskRoot, { recursive: true, force: true });
      rmSync(snapRoot, { recursive: true, force: true });
    }
  });

  it('R13: replaceBuiltInOptions=true 时严格标记与声明模型列表同源返回', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }, { model: 'other-custom' }] },
    }));
    try {
      const catalog = createModelCatalog();
      const detected = await catalog.detectModelCatalog('claude-code', { probeConfigDir: root });
      expect(detected?.models).toEqual(['custom-model', 'other-custom']);
      expect(detected?.claudePickerReplace).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R13: append 语义（replace 缺省/false）不携带严格标记，列表仍含合并结果', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'custom-model' }] },
    }));
    try {
      const catalog = createModelCatalog();
      const detected = await catalog.detectModelCatalog('claude-code', { probeConfigDir: root });
      expect(detected?.models).toContain('custom-model');
      expect(detected?.claudePickerReplace).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R16/R17: readClaudeReplaceCatalogue 只读快照返回声明模型与代际身份；边界条件 fail-soft', () => {
    const root = tempRoot();
    const settingsPath = join(root, 'settings.json');
    // 评审 shell 可能继承 relay 的 ANTHROPIC_BASE_URL；正向用例用干净 env，
    // 显式网关边界由下面专门的 override 用例覆盖。
    const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR } as NodeJS.ProcessEnv;
    writeFileSync(settingsPath, JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }, { model: 'other-custom' }] },
    }));
    try {
      const strict = readClaudeReplaceCatalogue({ configDir: root, env: cleanEnv });
      expect(strict?.models).toEqual(['custom-model', 'other-custom']);
      expect(strict?.identity).toContain(root);
      expect(strict?.identity).toMatch(/:[0-9]+:[0-9.]+:[0-9a-f]{64}$/);

      // R17 边界 1：显式 ANTHROPIC_BASE_URL（Bot 网关 env 层）禁用 picker。
      expect(readClaudeReplaceCatalogue({
        configDir: root,
        env: { ...cleanEnv, ANTHROPIC_BASE_URL: 'http://gw.example', ANTHROPIC_AUTH_TOKEN: 'tok' },
      })).toBeNull();
      // 显式 base override 也可能来自 botmux --settings overlay（settingsEnv）。
      expect(readClaudeReplaceCatalogue({
        configDir: root,
        env: cleanEnv,
        settingsEnv: { ANTHROPIC_BASE_URL: 'http://overlay.example' },
      })).toBeNull();

      // append 语义：不再是严格目录。
      writeFileSync(settingsPath, JSON.stringify({
        modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'custom-model' }] },
      }));
      expect(readClaudeReplaceCatalogue({ configDir: root, env: cleanEnv })).toBeNull();

      // 无 settings 文件：fail-soft null（不抛异常）。
      rmSync(settingsPath, { force: true });
      expect(readClaudeReplaceCatalogue({ configDir: root, env: cleanEnv })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R18: buildModelChoicesResponse 把 claudePickerReplace 元数据透传给 Dashboard', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'dash-custom' }] },
    }));
    try {
      const resp = await buildModelChoicesResponse('claude-code', { probeConfigDir: root });
      expect(resp.models).toEqual(['dash-custom']);
      expect(resp.claudePickerReplace).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R20: append 离线静态回退带不可枚举标记，服务层不缓存该结果（端点恢复后重探）', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'picker-custom' }] },
    }));
    try {
      // 直接探测器：无端点/磁盘目录 → picker + 静态内置回退，带标记且不可枚举。
      const models = await detectClaudeModels({ configDir: root });
      expect(models).toContain('picker-custom');
      expect(models).toContain('opus');
      expect((models as Record<string, unknown>)[CLAUDE_STATIC_FALLBACK_MARKER]).toBe(true);
      expect(Object.keys(models as unknown as object)).not.toContain(CLAUDE_STATIC_FALLBACK_MARKER);

      // 服务层：带标记的结果不写缓存 → 两次调用都重新走 adapter。
      let taggedCalls = 0;
      const taggedCatalog = createModelCatalog();
      const taggedAdapter = {
        detectModels: async () => {
          taggedCalls += 1;
          const list = ['picker-custom', 'opus'] as string[];
          Object.defineProperty(list, CLAUDE_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
          return list;
        },
      } as any;
      const opts = { probeConfigDir: root, runtimeExecutable: '/nonexistent/claude', adapterFactory: () => taggedAdapter };
      await taggedCatalog.detectModelCatalog('claude-code', opts);
      await taggedCatalog.detectModelCatalog('claude-code', opts);
      expect(taggedCalls).toBe(2);

      // 正对照：无标记的成功 live 结果正常缓存 → adapter 只调一次。
      let liveCalls = 0;
      const liveCatalog = createModelCatalog();
      const liveAdapter = { detectModels: async () => { liveCalls += 1; return ['endpoint-model']; } } as any;
      const liveOpts = { probeConfigDir: root, runtimeExecutable: '/nonexistent/claude', adapterFactory: () => liveAdapter };
      await liveCatalog.detectModelCatalog('claude-code', liveOpts);
      await liveCatalog.detectModelCatalog('claude-code', liveOpts);
      expect(liveCalls).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R23 authorizeClaudeModelWrite 统一写入授权', () => {
  const savedEnv = {
    base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX,
  };
  afterEach(() => {
    if (savedEnv.base !== undefined) process.env.ANTHROPIC_BASE_URL = savedEnv.base; else delete process.env.ANTHROPIC_BASE_URL;
    if (savedEnv.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = savedEnv.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (savedEnv.sandbox !== undefined) process.env.BOTMUX_SANDBOX = savedEnv.sandbox; else delete process.env.BOTMUX_SANDBOX;
  });

  it('customModelsOnly 时只放行 Bot custom 名单，空 model 放行', () => {
    const bot = { cliId: 'claude-code' as const, customModelsOnly: true, customModels: ['team-model'] };
    expect(authorizeClaudeModelWrite(bot, 'claude-code', 'team-model')).toEqual({ allowed: true });
    expect(authorizeClaudeModelWrite(bot, 'claude-code', '')).toEqual({ allowed: true });
    expect(authorizeClaudeModelWrite(bot, 'claude-code', undefined)).toEqual({ allowed: true });
    expect(authorizeClaudeModelWrite(bot, 'claude-code', 'opus')).toEqual({ allowed: false, reason: 'model_not_in_custom_picker' });
    // settings replace 名单即使存在也不叠加（helper 不应被调用影响结果）。
    expect(authorizeClaudeModelWrite({ ...bot, cliConfigDir: '/nonexistent-profile' }, 'claude-code', 'settings-model'))
      .toEqual({ allowed: false, reason: 'model_not_in_custom_picker' });
  });

  it('非 customOnly 时按当前 settings replace 名单授权', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4370-r23-policy-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
    }));
    delete process.env.ANTHROPIC_BASE_URL; delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.BOTMUX_SANDBOX;
    try {
      const bot = { cliId: 'claude-code' as const, cliConfigDir: root };
      expect(authorizeClaudeModelWrite(bot, 'claude-code', 'custom-model')).toEqual({ allowed: true });
      expect(authorizeClaudeModelWrite(bot, 'claude-code', 'opus')).toEqual({ allowed: false, reason: 'config_selection_changed' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('非 Claude Bot 无约束放行', () => {
    const bot = { cliId: 'codex' as const };
    expect(authorizeClaudeModelWrite(bot, 'codex', 'gpt-5')).toEqual({ allowed: true });
  });
});

describe('R24 authorizeClaudeModelWrite 原生 Claude 形态门控', () => {
  it('Codex 选择键即使存在 Claude replace settings 也放行（不被无关名单拒绝）', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4370-r24-codex-gate-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
    }));
    try {
      // bot 配置带 Claude profile 目录，但写入键是 codex：形态门控先于快照读取。
      const bot = { cliId: 'codex' as const, cliConfigDir: root };
      expect(authorizeClaudeModelWrite(bot, 'codex', 'gpt-5')).toEqual({ allowed: true });
      // wrapper 形态的 claude 键同样不套用原生 replace。
      expect(authorizeClaudeModelWrite({ cliId: 'claude-code' as const, wrapperCli: 'ttadk-x' }, 'ttadk-x-claude', 'opus'))
        .toEqual({ allowed: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R26/R27 无 Bot 冻结会话探测的配置根环境贯穿', () => {
  function scrubRelayEnv() {
    const saved = {
      home: process.env.HOME,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      base: process.env.ANTHROPIC_BASE_URL,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      sandbox: process.env.BOTMUX_SANDBOX,
    };
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.BOTMUX_SANDBOX;
    return saved;
  }
  function restoreRelayEnv(saved: ReturnType<typeof scrubRelayEnv>) {
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.claudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved.claudeConfigDir;
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base;
    else delete process.env.ANTHROPIC_BASE_URL;
    if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
    else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox;
    else delete process.env.BOTMUX_SANDBOX;
  }

  it('undefined botConfig 的 probe 在无 CLAUDE_CONFIG_DIR 时读受控 HOME 下的宿主 settings（fence 稳健）', () => {
    // Kimi R26 review 6163696342 阻断 2：本用例原先只改 HOME，fenced-run
    // 环境里继承的 CLAUDE_CONFIG_DIR 会按 catalogRoots 优先级劫持根解析。
    // 这里显式清掉 CCDIR 并把干净 env 贯穿 probe/policy。
    const hostHome = mkdtempSync(join(tmpdir(), 'pr4370-r26-policy-home-'));
    mkdirSync(join(hostHome, '.claude'), { recursive: true });
    writeFileSync(join(hostHome, '.claude', 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'host-only' }] },
    }));
    const saved = scrubRelayEnv();
    process.env.HOME = hostHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const cleanEnv = { PATH: process.env.PATH, HOME: hostHome, TMPDIR: process.env.TMPDIR };
      const probe = modelCatalogProbeContext('claude-code', undefined, cleanEnv);
      expect(probe.canProbe).toBe(true);
      expect(probe.configDir).toBeUndefined();
      expect(freshClaudeStrictModels(undefined, 'claude-code', cleanEnv)).toEqual(['host-only']);
    } finally {
      restoreRelayEnv(saved);
      rmSync(hostHome, { recursive: true, force: true });
    }
  });

  it('R27: 显式 CLAUDE_CONFIG_DIR 下同一个 baseEnv 贯穿读侧快照/探测器与写侧授权，replace 不被当 append', async () => {
    // Kimi R26 review 6163696342 阻断 1：无 Bot probe 曾返回 probeEnv=undefined，
    // 读侧 catalogRoots 回退 ~/.claude（append 名单 host-append + 静态内置），
    // 写侧 helper 默认 process.env 读到显式 env 根的 replace 名单 env-only，
    // 导致卡片把 replace 渲染成 append、卡片里的 opus 被写前守卫拒绝。
    const envRoot = mkdtempSync(join(tmpdir(), 'pr4370-r27-env-root-'));
    const homeRoot = mkdtempSync(join(tmpdir(), 'pr4370-r27-home-root-'));
    writeFileSync(join(envRoot, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'env-only' }] },
    }));
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    // 回退根（旧代码读侧会落到这里）只有 append 语义的同名形态名单。
    writeFileSync(join(homeRoot, '.claude', 'settings.json'), JSON.stringify({
      modelPicker: { options: [{ model: 'host-append' }] },
    }));
    const saved = scrubRelayEnv();
    process.env.HOME = homeRoot;
    // 注意：不设置 process.env.CLAUDE_CONFIG_DIR——断言必须经传入的 baseEnv
    // 贯穿生效，而不是靠写侧 helper 的 process.env 默认值。
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: homeRoot,
      TMPDIR: process.env.TMPDIR,
      CLAUDE_CONFIG_DIR: envRoot,
    };
    try {
      const probe = modelCatalogProbeContext('claude-code', undefined, baseEnv);
      expect(probe.canProbe).toBe(true);
      expect(probe.configDir).toBeUndefined();
      // 守卫：无 Bot 宿主探测必须把同一 baseEnv 作为 probeEnv 带出（M50 变异点）。
      expect(probe.probeEnv).toBe(baseEnv);
      // R28：没有真实 Botmux overlay 时 probeSettingsEnv 必须为空——把 baseEnv
      // 同时当成最高层 overlay 会让继承网关覆盖 settings.json 网关（M51 变异点）。
      expect(probe.probeSettingsEnv).toBeUndefined();

      // 写侧：freshClaudeStrictModels 经 probe 的 env 读显式根 → env-only。
      expect(freshClaudeStrictModels(undefined, 'claude-code', baseEnv)).toEqual(['env-only']);

      // 读侧探测器：拿到同一 probeEnv 后 replace 短路，只返回声明名单，
      // 不合并回退根的 append 项或静态内置表（opus 不得出现）。
      const readModels = await detectClaudeModels({
        env: probe.probeEnv,
        settingsEnv: probe.probeSettingsEnv,
        configDir: probe.configDir,
      });
      expect(readModels).toEqual(['env-only']);

      // 服务层 replace 标志与 models 同源（session picker 的严格分支依据）：
      // 把 probe 字段喂给真实 catalog 服务，应得到 claudePickerReplace=true。
      const catalog = await detectModelCatalog('claude-code', {
        probeEnv: probe.probeEnv,
        probeSettingsEnv: probe.probeSettingsEnv,
        probeConfigDir: probe.configDir,
        runtimeExecutable: process.execPath,
      });
      expect(catalog?.claudePickerReplace).toBe(true);
      expect(catalog?.models).toEqual(['env-only']);
    } finally {
      restoreRelayEnv(saved);
      rmSync(envRoot, { recursive: true, force: true });
      rmSync(homeRoot, { recursive: true, force: true });
    }
  });

  it('R28: 无 Bot 探测不把继承 env 伪装成 overlay；settings.json 网关优先于继承网关（双端点）', async () => {
    // Kimi R27 review 6163919405 阻断：R27 把 baseEnv 同时设为 probeEnv 与
    // probeSettingsEnv，而探测合并序是 继承 env < settings.json env < overlay，
    // 导致继承网关 A 被重复提升为最高层、覆盖 settings.json 的网关 B。
    const envRoot = mkdtempSync(join(tmpdir(), 'pr4370-r28-env-root-'));
    // settings.json 自己的 env 指向网关 B（本机 CLI 配置层，应压过继承 A）。
    writeFileSync(join(envRoot, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://gateway-b.example', ANTHROPIC_AUTH_TOKEN: 'token-b' },
    }));
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      CLAUDE_CONFIG_DIR: envRoot,
      ANTHROPIC_BASE_URL: 'http://gateway-a.example',
      ANTHROPIC_AUTH_TOKEN: 'token-a',
    };
    const urls: string[] = [];
    const fakeFetch = (async (url: unknown) => {
      const u = String(url);
      urls.push(u);
      const id = u.includes('gateway-b') ? 'gateway-b-model' : 'gateway-a-model';
      return { ok: true, text: async () => JSON.stringify({ data: [{ id }] }) };
    }) as unknown as typeof fetch;
    try {
      const probe = modelCatalogProbeContext('claude-code', undefined, baseEnv);
      expect(probe.probeEnv).toBe(baseEnv);
      expect(probe.probeSettingsEnv).toBeUndefined();

      const models = await detectClaudeModels({
        env: probe.probeEnv,
        settingsEnv: probe.probeSettingsEnv,
        configDir: probe.configDir,
        fetchImpl: fakeFetch,
      });
      // 合并序正确时请求必须发往 settings.json 的网关 B，而不是继承的 A。
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('gateway-b.example/v1/models');
      expect(models).toEqual(['gateway-b-model']);
    } finally {
      rmSync(envRoot, { recursive: true, force: true });
    }
  });
});
