import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import { setGroupDefaultModels } from '../src/services/group-default-models-store.js';

let dir: string;
let configPath: string;

beforeEach(() => {
  registry.__testOnly_resetBotRegistry();
  dir = mkdtempSync(join(tmpdir(), 'botmux-group-models-'));
  configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  writeFileSync(configPath, JSON.stringify([
    { larkAppId: 'app-a', larkAppSecret: 'test-secret', cliId: 'codex', model: 'global', groupDefaultModels: { oc_existing: { codex: 'existing' } } },
    { larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code' },
  ]));
});

afterEach(() => {
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('persists per-bot/per-group changes, reloads them, and clears without affecting other groups', async () => {
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  await Promise.all([
    setGroupDefaultModels('app-a', 'oc_a', { codex: 'model-a', 'claude-code': 'sonnet' }),
    setGroupDefaultModels('app-a', 'oc_b', { codex: 'model-b' }),
    setGroupDefaultModels('app-b', 'oc_a', { 'claude-code': 'opus' }),
  ]);
  const disk = () => JSON.parse(readFileSync(configPath, 'utf8'));
  expect(registry.getBot('app-a').config.groupDefaultModels).toEqual(disk()[0].groupDefaultModels);
  expect(registry.loadBotConfigs()[0].groupDefaultModels).toEqual(disk()[0].groupDefaultModels);
  expect(disk()[0].groupDefaultModels.oc_existing).toEqual({ codex: 'existing' });
  expect(disk()[1].groupDefaultModels.oc_a).toEqual({ 'claude-code': 'opus' });
  await setGroupDefaultModels('app-a', 'oc_a', { codex: '', 'claude-code': '' });
  expect(disk()[0].groupDefaultModels.oc_a).toBeUndefined();
  expect(disk()[0].groupDefaultModels.oc_b).toEqual({ codex: 'model-b' });
  expect(disk()[0].model).toBe('global');
  await expect(setGroupDefaultModels('app-a', 'oc_a', { codex: { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' } })).resolves.toMatchObject({ ok: true });
  expect(registry.getBot('app-a').config.cliId).toBe('codex');
  await expect(setGroupDefaultModels('app-b', 'oc_a', { 'claude-code': { model: 'haiku', reasoningEffort: 'high' } })).resolves.toEqual({ ok: false, reason: 'unsupported_reasoning_effort' });
  const before = readFileSync(configPath, 'utf8');
  await expect(setGroupDefaultModels('app-a', 'oc_b', { codex: 123 })).rejects.toThrow();
  expect(readFileSync(configPath, 'utf8')).toBe(before);
});

it('persists and reloads Antigravity effort and refuses unsupported levels without changing disk', async () => {
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  // Unsuffixed base models honor standalone low/medium/high; the fixture must use
  // one rather than a tier id that encodes the level in the model name.
  await expect(setGroupDefaultModels('app-a', 'oc_agy', { antigravity: { model: 'gemini-4-neon', reasoningEffort: 'high' } })).resolves.toMatchObject({ ok: true });
  expect(registry.loadBotConfigs()[0].groupDefaultModels?.oc_agy).toEqual({ antigravity: { model: 'gemini-4-neon', reasoningEffort: 'high' } });
  const before = readFileSync(configPath, 'utf8');
  await expect(setGroupDefaultModels('app-a', 'oc_agy', { antigravity: { reasoningEffort: 'max' } })).resolves.toEqual({ ok: false, reason: 'unsupported_reasoning_effort' });
  expect(readFileSync(configPath, 'utf8')).toBe(before);

  // A hyphenated tier id encodes the tier itself: an explicit standalone effort
  // is rejected by the capability table and must not touch disk.
  const tierBefore = readFileSync(configPath, 'utf8');
  await expect(setGroupDefaultModels('app-a', 'oc_tier', { antigravity: { model: 'gemini-4-argon-high', reasoningEffort: 'high' } })).resolves.toEqual({ ok: false, reason: 'unsupported_reasoning_effort' });
  expect(readFileSync(configPath, 'utf8')).toBe(tierBefore);
  expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].groupDefaultModels?.oc_tier).toBeUndefined();
});

it('R20: 群默认 Claude 模型写入复用 settings replace 名单，名单外值拒绝且不落盘', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'botmux-group-replace-'));
  writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
    modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
  }));
  const customConfig = join(dir, 'bots-replace.json');
  writeFileSync(customConfig, JSON.stringify([
    { larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code', cliConfigDir: profileDir },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  const saved = {
    base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX,
  };
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.BOTMUX_SANDBOX;
  try {
    await expect(setGroupDefaultModels('app-b', 'oc_g', { 'claude-code': { model: 'opus' } }))
      .resolves.toEqual({ ok: false, reason: 'config_selection_changed' });
    expect(readFileSync(customConfig, 'utf8')).not.toContain('oc_g');

    await expect(setGroupDefaultModels('app-b', 'oc_g', { 'claude-code': { model: 'custom-model' } }))
      .resolves.toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(customConfig, 'utf8'))[0].groupDefaultModels.oc_g['claude-code'].model).toBe('custom-model');
  } finally {
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
    if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
    rmSync(profileDir, { recursive: true, force: true });
  }
});

it('R21: 群默认写入在 Bot customModelsOnly 独占时不被 settings replace 名单误拒', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'botmux-group-custom-only-'));
  writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
    modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'settings-model' }] },
  }));
  const customConfig = join(dir, 'bots-custom-only.json');
  writeFileSync(customConfig, JSON.stringify([
    {
      larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code',
      cliConfigDir: profileDir, customModelsOnly: true, customModels: ['team-model'],
    },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  const saved = {
    base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX,
  };
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.BOTMUX_SANDBOX;
  try {
    // Bot custom 名单内的 team-model 必须放行（R20 时此处被 settings 名单误拒）。
    await expect(setGroupDefaultModels('app-b', 'oc_g', { 'claude-code': { model: 'team-model' } }))
      .resolves.toMatchObject({ ok: true });
    const disk = JSON.parse(readFileSync(customConfig, 'utf8'));
    expect(disk[0].groupDefaultModels.oc_g['claude-code'].model).toBe('team-model');

    // 对照：customModelsOnly 关闭时，settings replace 名单外的值仍被拒（R20 行为不回退）。
    writeFileSync(customConfig, JSON.stringify([
      { larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code', cliConfigDir: profileDir },
    ]));
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
    await expect(setGroupDefaultModels('app-b', 'oc_h', { 'claude-code': { model: 'opus' } }))
      .resolves.toEqual({ ok: false, reason: 'config_selection_changed' });
  } finally {
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
    if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
    rmSync(profileDir, { recursive: true, force: true });
  }
});

it('R22: 群默认写入在 customModelsOnly 下按 Bot custom 名单校验，名单外值拒绝', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'botmux-group-custom-only2-'));
  writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
    modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'settings-model' }] },
  }));
  const customConfig = join(dir, 'bots-custom-only2.json');
  writeFileSync(customConfig, JSON.stringify([
    { larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code', cliConfigDir: profileDir, customModelsOnly: true, customModels: ['team-model'] },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  const saved = { base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX };
  delete process.env.ANTHROPIC_BASE_URL; delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.BOTMUX_SANDBOX;
  try {
    await expect(setGroupDefaultModels('app-b', 'oc_g', { 'claude-code': { model: 'opus' } }))
      .resolves.toEqual({ ok: false, reason: 'model_not_in_custom_picker' });
    expect(readFileSync(customConfig, 'utf8')).not.toContain('oc_g');
    await expect(setGroupDefaultModels('app-b', 'oc_g', { 'claude-code': { model: 'team-model' } }))
      .resolves.toMatchObject({ ok: true });
  } finally {
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
    if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
    rmSync(profileDir, { recursive: true, force: true });
  }
});

it('R24: 仅修改 Codex 条目时，未变更的既有 Claude 条目不阻断群默认写入', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'botmux-group-r24-'));
  writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
    modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'settings-model' }] },
  }));
  const customConfig = join(dir, 'bots-r24.json');
  writeFileSync(customConfig, JSON.stringify([
    {
      larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code',
      cliConfigDir: profileDir, customModelsOnly: true, customModels: ['team-model'],
      groupDefaultModels: { oc_g: { 'claude-code': { model: 'opus' }, codex: { model: 'old-codex' } } },
    },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  const saved = { base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX };
  delete process.env.ANTHROPIC_BASE_URL; delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.BOTMUX_SANDBOX;
  try {
    // Claude 条目与持久化一致（未修改）→ 跳过策略；仅 Codex 变更。
    const r = await setGroupDefaultModels('app-b', 'oc_g', {
      codex: { model: 'gpt-team' },
      'claude-code': { model: 'opus' },
    });
    expect(r).toMatchObject({ ok: true });
    const disk = JSON.parse(readFileSync(customConfig, 'utf8'))[0];
    expect(disk.groupDefaultModels.oc_g.codex.model).toBe('gpt-team');
    expect(disk.groupDefaultModels.oc_g['claude-code'].model).toBe('opus');
  } finally {
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
    if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
    rmSync(profileDir, { recursive: true, force: true });
  }
});

it('R26: 未变更条目的推理强度预检不阻断无关 CLI 更新（effort 校验移到变更 diff 之后）', async () => {
  // Kimi R25 review 6163394352 阻断 2：持久化的 Claude haiku+high 本身是
  // 不支持的 effort 组合（haiku 不提供任何 reasoning effort），Dashboard
  // 提交全量 map 且该条目未修改时，锁外全量 effort 预检仍返回
  // unsupported_reasoning_effort，导致仅改 Codex 的更新不落盘。
  const customConfig = join(dir, 'bots-r26.json');
  writeFileSync(customConfig, JSON.stringify([
    {
      larkAppId: 'app-b', larkAppSecret: 'test-secret', cliId: 'claude-code',
      groupDefaultModels: {
        oc_g: {
          'claude-code': { model: 'haiku', reasoningEffort: 'high' },
          codex: { model: 'old-codex' },
        },
      },
    },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  const r = await setGroupDefaultModels('app-b', 'oc_g', {
    codex: { model: 'gpt-team' },
    'claude-code': { model: 'haiku', reasoningEffort: 'high' },
  });
  expect(r).toMatchObject({ ok: true });
  const disk = JSON.parse(readFileSync(customConfig, 'utf8'))[0];
  expect(disk.groupDefaultModels.oc_g.codex.model).toBe('gpt-team');
  // 未变更的 Claude 条目原样保留（包括旧策略下持久化的 effort）。
  expect(disk.groupDefaultModels.oc_g['claude-code']).toEqual({ model: 'haiku', reasoningEffort: 'high' });

  // 负对照：实际变更的条目携带不支持的 effort 时守卫仍必须拒绝且不落盘
  // （把已持久化的 haiku+high 改成 haiku+max：haiku 不支持任何 effort）。
  const diskBeforeReject = readFileSync(customConfig, 'utf8');
  const r2 = await setGroupDefaultModels('app-b', 'oc_g', {
    'claude-code': { model: 'haiku', reasoningEffort: 'max' },
  });
  expect(r2).toEqual({ ok: false, reason: 'unsupported_reasoning_effort' });
  expect(readFileSync(customConfig, 'utf8')).toBe(diskBeforeReject);
});

it('persists Codex group serviceTier default and validates non-default tiers against catalog', async () => {
  const customConfig = join(dir, 'bots-tier.json');
  writeFileSync(customConfig, JSON.stringify([
    { larkAppId: 'app-tier', larkAppSecret: 'test-secret', cliId: 'codex', model: 'gpt-6.2-astra', serviceTier: 'priority' },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));

  const resDefault = await setGroupDefaultModels('app-tier', 'oc_tier', {
    codex: { model: 'gpt-6.2-astra', reasoningEffort: 'low', serviceTier: 'default' },
  });
  expect(resDefault).toEqual({
    ok: true,
    models: { codex: { model: 'gpt-6.2-astra', reasoningEffort: 'low', serviceTier: 'default' } },
  });
  expect(JSON.parse(readFileSync(customConfig, 'utf8'))[0].groupDefaultModels.oc_tier.codex)
    .toEqual({ model: 'gpt-6.2-astra', reasoningEffort: 'low', serviceTier: 'default' });

  const tierCatalog = await import('../src/services/codex-service-tier-catalog.js');
  const spy = vi.spyOn(tierCatalog, 'validateCodexServiceTier');
  try {
    spy.mockResolvedValueOnce({ ok: false, error: 'not_supported_by_model' });
    const rejected = await setGroupDefaultModels('app-tier', 'oc_tier', {
      codex: { model: 'gpt-6.2-astra', serviceTier: 'ultrafast' },
    });
    expect(rejected).toEqual({ ok: false, reason: 'service_tier_not_supported_by_model' });

    spy.mockResolvedValueOnce({ ok: true });
    const accepted = await setGroupDefaultModels('app-tier', 'oc_tier', {
      codex: { model: 'gpt-6.2-astra', serviceTier: 'priority' },
    });
    expect(accepted).toEqual({ ok: true, models: { codex: { model: 'gpt-6.2-astra', serviceTier: 'priority' } } });

    let releaseProbe!: (v: { ok: true }) => void;
    spy.mockImplementationOnce(() => new Promise(resolve => { releaseProbe = resolve; }));
    const pendingWrite = setGroupDefaultModels('app-tier', 'oc_race', {
      codex: { serviceTier: 'ultrafast' },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const mutated = JSON.parse(readFileSync(customConfig, 'utf8'));
    mutated[0].model = 'gpt-changed-mid-probe';
    writeFileSync(customConfig, JSON.stringify(mutated));
    releaseProbe({ ok: true });
    const raceResult = await pendingWrite;
    expect(raceResult).toEqual({ ok: false, reason: 'config_selection_changed' });
    expect(JSON.parse(readFileSync(customConfig, 'utf8'))[0].groupDefaultModels?.oc_race).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it('rejects non-default group serviceTier with codexProfile in both directions', async () => {
  const { assertCodexProfileConfig, CodexProfileError } = await import('../src/services/codex-profiles.js');
  const customConfig = join(dir, 'bots-profile-tier.json');
  writeFileSync(customConfig, JSON.stringify([
    { larkAppId: 'app-prof', larkAppSecret: 'test-secret', cliId: 'codex', model: 'gpt-6.2-astra', codexProfile: 'team' },
  ]));
  vi.stubEnv('BOTS_CONFIG', customConfig);
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));

  const before = readFileSync(customConfig, 'utf8');
  const rejected = await setGroupDefaultModels('app-prof', 'oc_prof', {
    codex: { model: 'gpt-6.2-astra', serviceTier: 'priority' },
  });
  expect(rejected).toEqual({ ok: false, reason: 'unsupported_service_tier' });
  expect(readFileSync(customConfig, 'utf8')).toBe(before);

  const allowedDefault = await setGroupDefaultModels('app-prof', 'oc_prof', {
    codex: { model: 'gpt-6.2-astra', serviceTier: 'default' },
  });
  expect(allowedDefault).toEqual({ ok: true, models: { codex: { model: 'gpt-6.2-astra', serviceTier: 'default' } } });

  expect(() => assertCodexProfileConfig({
    cliId: 'codex',
    groupDefaultModels: { oc_prof: { codex: { serviceTier: 'priority' } } },
  })).toThrow(CodexProfileError);
  expect(() => assertCodexProfileConfig({
    cliId: 'codex',
    groupDefaultModels: { oc_prof: { codex: { serviceTier: 'default' } } },
  })).not.toThrow();
});
