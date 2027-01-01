/**
 * Unit tests for the /config bot-config store: operational-field set/unset
 * round-trips through bots.json + the in-memory registry (no daemon restart),
 * and the sensitive allowedUsers path (re-resolve + self-lockout guard).
 *
 * Run: pnpm vitest run test/bot-config-store.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { limitModelOptions } from '../src/core/model-value-pattern.js';
import { validateCodexServiceTier } from '../src/services/codex-service-tier-catalog.js';
import { resolveEffectiveFeedbackPolicy, type FeedbackPolicyLayer } from '../src/services/feedback-policy-resolver.js';
import { claudeConfigIdentity } from '../src/adapters/cli/claude-model-catalog.js';
import { botConfigSandboxMode } from '../src/adapters/cli/sandbox-mode.js';

vi.mock('../src/services/codex-service-tier-catalog.js', () => ({
  validateCodexServiceTier: vi.fn(async () => ({ ok: true })),
  // No live model catalogue: reasoning levels fall back to the static table.
  loadCodexServiceTierCatalog: vi.fn(async () => null),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) { this.opts = opts; }
  }
  return { Client: FakeClient };
});

// Stub the Lark client so setBotAllowedUsers resolves emails/on_ → fake open_ids
// without any network. Mirrors resolveAllowedUsersWithMap's contract: pass ou_
// through, on_xxx → ou_xxx, email → ou_<localpart> (except ghost@*, which models
// a definitive miss: no such user / not visible), anything else is dropped.
vi.mock('../src/im/lark/client.js', () => ({
  resolveAllowedUsersWithMap: async (_appId: string, raw: string[]) => {
    const map = new Map<string, string>();
    const resolved: string[] = [];
    const entryStatus = new Map<string, 'resolved' | 'transient' | 'definitive'>();
    for (const v of raw) {
      let id: string | undefined;
      if (v.startsWith('ou_')) id = v;
      else if (v.startsWith('on_')) id = 'ou_' + v.slice(3);
      else if (v.includes('@') && !v.startsWith('ghost@')) id = 'ou_' + v.split('@')[0];
      if (id) { resolved.push(id); map.set(v, id); entryStatus.set(v, 'resolved'); }
      else entryStatus.set(v, 'definitive');
    }
    const definitiveMisses = raw.filter(v => entryStatus.get(v) === 'definitive');
    return { resolved, map, entryStatus, definitiveMisses };
  },
}));

async function freshModules() {
  vi.resetModules();
  const registry = await import('../src/bot-registry.js');
  const store = await import('../src/services/bot-config-store.js');
  const pinStreamingCardChange = await import('../src/services/pin-streaming-card-change.js');
  const sessionGroups = await import('../src/services/session-groups-store.js');
  const awaySummaryFocusRevocation = await import('../src/services/away-summary-focus-revocation.js');
  return { registry, store, pinStreamingCardChange, sessionGroups, awaySummaryFocusRevocation };
}

it('loads safe gateway model IDs and preserves the configured order', async () => {
  const { registry } = await freshModules();
  const additional = Array.from({ length: 50 }, (_, i) => `gateway/model-${i}`);
  const [config] = registry.parseBotConfigsFromText(JSON.stringify([{
    larkAppId: 'app_custom_models', larkAppSecret: 'secret', cliId: 'claude-code',
    customModels: [' gateway/model_v2:1.0 ', 'gateway/model_v2:1.0', 'Gateway/model_v2:1.0', 'two-2', '', 'two words',
      'newline\n', 'command;separator', '../relative', 'x'.repeat(65), 1, ...additional],
  }]));
  expect(config.customModels).toEqual(['gateway/model_v2:1.0', 'Gateway/model_v2:1.0', 'two-2', ...additional.slice(0, 47)]);
});

it('enables customModelsOnly only for a JSON boolean true', async () => {
  const { registry } = await freshModules();
  const configs = registry.parseBotConfigsFromText(JSON.stringify([true, false, 'true', 1].map((value, index) => ({
    larkAppId: `app_custom_models_only_${index}`, larkAppSecret: 'secret', cliId: 'claude-code',
    customModels: ['gateway/model'], customModelsOnly: value,
  }))));
  expect(configs.map(config => config.customModelsOnly === true)).toEqual([true, false, false, false]);
});

it('keeps the configured model inside the /botconfig dropdown cap', async () => {
  const { registry, store } = await freshModules();
  const { buildConfigCard } = await import('../src/im/lark/card-builder.js');
  const models = Array.from({ length: 75 }, (_, i) => `gateway/model-${i}`);
  const current = `gateway/${'x'.repeat(120)}`;
  const appId = 'app_custom_model_dropdown';
  registry.registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code',
    model: current, customModels: models });
  const data = store.getConfigCardData(appId, ['sonnet']);
  const card = JSON.parse(buildConfigCard(data!));
  const select = card.elements.flatMap((e: any) => e.actions ?? [])
    .find((action: any) => action.value?.field === 'model');
  expect(select.initial_option).toBe(current);
  expect(select.options.map((option: any) => option.value)).toEqual(['__unset__', ...models.slice(0, 48), current]);
});

it.each([
  { customModels: ['gateway/second', 'gateway/first'] },
  { customModels: [] },
])('shows a previous model without offering it in a custom-only /botconfig card ($customModels)', async ({ customModels }) => {
  const { registry, store } = await freshModules();
  const { buildConfigCard } = await import('../src/im/lark/card-builder.js');
  const appId = 'app_custom_models_only_dropdown';
  registry.registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code',
    model: 'previous-model', customModels, customModelsOnly: true });

  const data = store.getConfigCardData(appId, ['sonnet']);
  const card = JSON.parse(buildConfigCard(data!));
  const select = card.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.field === 'model');
  expect(select.options.map((option: any) => option.value)).toEqual(['__unset__', ...customModels]);
  expect(select.placeholder.content).toContain('previous-model');
  expect(select.initial_option).toBeUndefined();
});

it('keeps a pending selection and the active model inside a full session dropdown', () => {
  const models = Array.from({ length: 50 }, (_, i) => `gateway/model-${i}`);
  expect(limitModelOptions([...models, 'gateway/active', 'gateway/pinned'], 'gateway/pinned', false, 'gateway/active'))
    .toEqual([...models.slice(0, 48), 'gateway/active', 'gateway/pinned']);
});

describe('bot-config store', () => {
  let configPath: string;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cfgstore-'));
    configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    // Isolate the allowedUsers sidecar (setBotAllowedUsers writes it) into the
    // same tmp dir so tests don't pollute the real ~/.botmux/data.
    process.env.SESSION_DATA_DIR = dir;
    vi.mocked(validateCodexServiceTier).mockReset().mockResolvedValue({ ok: true });
  });
  afterEach(() => { delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR; });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      ...entry,
    }], null, 2), 'utf-8');
  }
  function readConfig(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
  }
  async function loaded(entry: Record<string, unknown> = {}) {
    writeConfig(entry);
    const { registry, store, pinStreamingCardChange, sessionGroups, awaySummaryFocusRevocation } = await freshModules();
    registry.loadBotConfigs().forEach((c: any) => registry.registerBot(c));
    return { registry, store, pinStreamingCardChange, sessionGroups, awaySummaryFocusRevocation };
  }

  it('validates and hot-switches a per-Bot OpenAPI origin on save and unset', async () => {
    const { registry, store } = await loaded();
    const switchDomain = vi.fn(() => true);
    registry.registerLarkDomainConnection('app_default', { switchDomain });
    switchDomain.mockClear();
    const spec = store.findConfigField('openApiBaseUrl')!;

    expect(await store.applyConfigField('app_default', spec, 'https://open-api.example.com/path'))
      .toMatchObject({ ok: false, reason: 'invalid_open_api_base_url' });
    expect(readConfig().openApiBaseUrl).toBeUndefined();
    expect(switchDomain).not.toHaveBeenCalled();

    expect(await store.applyConfigField('app_default', spec, 'https://open-api.example.com/')).toMatchObject({ ok: true });
    expect(readConfig().openApiBaseUrl).toBe('https://open-api.example.com');
    expect(switchDomain).toHaveBeenLastCalledWith('https://open-api.example.com');

    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig().openApiBaseUrl).toBeUndefined();
    expect(switchDomain).toHaveBeenLastCalledWith('https://open.feishu.cn');
  });

  it('rejects persisting clientAssertion + custom OpenAPI base before disk, memory or client change', async () => {
    // R15（Kimi R14 review 6195803998）：/botconfig 写入必须在 rmwBotEntry
    // 落盘前按候选 effective origin 拒绝组合；走真实 store，断言失败且
    // 磁盘 bots.json / 内存 config / 已注册 Client 三者均不变。
    const { registry, store } = await loaded({
      larkAppSecret: '',
      clientAssertion: { command: 'printf', args: ['assertion-token'] },
    });
    const appId = 'app_default';
    const clientBefore = registry.getBot(appId).client;
    const spec = store.findConfigField('openApiBaseUrl')!;

    const result = await store.applyConfigField(appId, spec, 'https://open-api.example.com');

    expect(result).toMatchObject({ ok: false });
    const reason = String((result as { reason?: string }).reason ?? '');
    expect(reason).toContain('client_assertion_custom_base_unsupported');
    expect(reason).toContain('clientAssertion');
    // 磁盘未写入自定义基址。
    expect(readConfig().openApiBaseUrl).toBeUndefined();
    // 内存 config 未同步。
    expect(registry.getBot(appId).config.openApiBaseUrl).toBeUndefined();
    // 落盘前拒绝 → 不触发 refresh，Client 实例保持不变。
    expect(registry.getBot(appId).client).toBe(clientBefore);
  });

  it('rechecks a card model pick against the persisted custom-only list', async () => {
    const { registry, store } = await loaded({ model: 'opus' });
    const model = store.findConfigField('model')!;
    const picker = { selectionKey: 'claude-code', requirePickerModelChoice: true };
    writeConfig({ model: 'opus', customModelsOnly: true, customModels: [' gateway/model ', 'not a valid model'] });

    expect(await store.applyConfigField('app_default', model, 'sonnet', picker))
      .toMatchObject({ ok: false, reason: 'model_not_in_custom_picker' });
    expect(readConfig().model).toBe('opus');
    expect(registry.getBot('app_default').config.model).toBe('opus');

    expect(await store.applyConfigField('app_default', model, 'gateway/model', picker)).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('gateway/model');
    expect(await store.applyConfigField('app_default', model, null, picker)).toMatchObject({ ok: true });
    expect(readConfig().model).toBeUndefined();
  });

  it('rejects a default-model card write whose cliConfigDir generation changed under the write lock', async () => {
    const { store } = await loaded({ model: 'opus', cliConfigDir: '/profiles/b' });
    const model = store.findConfigField('model')!;

    const stale = await store.applyConfigField('app_default', model, 'a-only-model', {
      selectionKey: 'claude-code',
      cliConfigDir: '/profiles/a',
      requirePickerModelChoice: true,
    });
    expect(stale).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig().model).toBe('opus');

    const current = await store.applyConfigField('app_default', model, 'b-model', {
      selectionKey: 'claude-code',
      cliConfigDir: '/profiles/b',
      requirePickerModelChoice: true,
    });
    expect(current).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('b-model');
  });

  it('normalizes a trailing-slash persisted cliConfigDir before the write-lock generation compare', async () => {
    const { store } = await loaded({ model: 'opus', cliConfigDir: '/profiles/team/' });
    const model = store.findConfigField('model')!;
    // 卡片携带 registry 归一化后的无尾斜杠路径；锁内原始 entry 带尾斜杠。
    const r = await store.applyConfigField('app_default', model, 'team-model', {
      selectionKey: 'claude-code',
      cliConfigDir: '/profiles/team',
      requirePickerModelChoice: true,
    });
    expect(r).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('team-model');
  });

  it('does not apply the cliConfigDir generation gate to CLIs that do not support config dir', async () => {
    // Codex now honors cliConfigDir (CODEX_HOME); relay remains an unsupported CLI.
    const { store } = await loaded({ cliId: 'relay', model: 'opus' });
    const model = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_default', model, 'gpt-5', {
      selectionKey: 'relay',
      cliConfigDir: '/profiles/whatever',
      requirePickerModelChoice: true,
    });
    expect(r).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('gpt-5');
  });

  it('R13: 写锁内按当前 replace 严格目录拒绝名单外模型（旧卡绕过），名单内放行', async () => {
    const { store } = await loaded({ model: 'opus', cliConfigDir: '/profiles/replace' });
    const model = store.findConfigField('model')!;
    const precondition = {
      selectionKey: 'claude-code',
      cliConfigDir: '/profiles/replace',
      requirePickerModelChoice: true,
      strictPickerModels: ['custom-model'],
    };

    const stale = await store.applyConfigField('app_default', model, 'opus', precondition);
    expect(stale).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig().model).toBe('opus');

    const accepted = await store.applyConfigField('app_default', model, 'custom-model', precondition);
    expect(accepted).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('custom-model');
  });

  it('R13: 严格目录前置条件下清除模型（null）仍放行', async () => {
    const { store } = await loaded({ model: 'custom-model' });
    const model = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_default', model, null, {
      selectionKey: 'claude-code',
      requirePickerModelChoice: true,
      strictPickerModels: ['custom-model'],
    });
    expect(r).toMatchObject({ ok: true });
    expect(readConfig().model).toBeUndefined();
  });

  it('R16: 严格名单 + settings 代际身份一致才放行；点击后 replace A→B 身份翻转则拒绝', async () => {
    const { store } = await loaded({ model: 'opus', cliConfigDir: '/profiles/replace' });
    const model = store.findConfigField('model')!;
    // 与锁内重读使用同一函数、同一进程环境与目录 → 身份逐字一致（目录不存在时为 :absent 指纹）。
    const currentIdentity = claudeConfigIdentity(process.env, '/profiles/replace');
    const precondition = {
      selectionKey: 'claude-code',
      cliConfigDir: '/profiles/replace',
      requirePickerModelChoice: true,
      strictPickerModels: ['custom-model'],
    };

    const accepted = await store.applyConfigField('app_default', model, 'custom-model', {
      ...precondition,
      strictConfigIdentity: currentIdentity,
    });
    expect(accepted).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('custom-model');

    // 名单仍包含该值，但点击后 settings 代际已从 A 翻到 B（旧身份失效）→ 拒绝落盘。
    const staleGeneration = await store.applyConfigField('app_default', model, 'custom-model', {
      ...precondition,
      strictConfigIdentity: 'replace-generation-A-old-fingerprint',
    });
    expect(staleGeneration).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    // 第二次写入被拒，持久值保持第一次成功写入的 custom-model。
    expect(readConfig().model).toBe('custom-model');
  });

  it('R18: 锁内从 fresh entry 重读 replace 名单；无 strict 前置的 append 旧卡在翻转后也被拒', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'botmux-r18-profile-'));
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
    }));
    // 评审 shell 可能继承 relay 的 ANTHROPIC_BASE_URL/BOTMUX_SANDBOX，会改变
    // probe 上下文的 override/canProbe 判定；本用例显式隔离这些环境变量。
    const saved = {
      base: process.env.ANTHROPIC_BASE_URL,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      sandbox: process.env.BOTMUX_SANDBOX,
    };
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.BOTMUX_SANDBOX;
    try {
      const { store } = await loaded({ model: 'opus', cliConfigDir: profileDir });
      const model = store.findConfigField('model')!;
      // 模拟 append 时期渲染的旧卡：不带任何 strict 前置条件。
      const stale = await store.applyConfigField('app_default', model, 'opus', {
        selectionKey: 'claude-code',
        requirePickerModelChoice: true,
        actorOpenId: 'ou_owner',
      });
      expect(stale).toMatchObject({ ok: false, reason: 'config_selection_changed' });
      expect(readConfig().model).toBe('opus');

      const accepted = await store.applyConfigField('app_default', model, 'custom-model', {
        selectionKey: 'claude-code',
        requirePickerModelChoice: true,
        actorOpenId: 'ou_owner',
      });
      expect(accepted).toMatchObject({ ok: true });
      expect(readConfig().model).toBe('custom-model');
    } finally {
      if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base;
      else delete process.env.ANTHROPIC_BASE_URL;
      if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
      else delete process.env.ANTHROPIC_AUTH_TOKEN;
      if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox;
      else delete process.env.BOTMUX_SANDBOX;
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('R19: customModelsOnly 独占时锁内 fresh settings replace 复核让位，Bot custom 名单内值放行', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'botmux-r19-profile-'));
    // settings replace 名单与 Bot custom 名单冲突（Kimi R19 复现形态）。
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'settings-model' }] },
    }));
    const saved = {
      base: process.env.ANTHROPIC_BASE_URL,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      sandbox: process.env.BOTMUX_SANDBOX,
    };
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.BOTMUX_SANDBOX;
    try {
      const { store } = await loaded({
        model: 'opus',
        cliConfigDir: profileDir,
        customModelsOnly: true,
        customModels: ['team-model'],
        allowedUsers: ['ou_owner'],
      });
      const model = store.findConfigField('model')!;
      // 卡片前置带 cliConfigDir 代际；custom-only 校验应放行 team-model，
      // 且 fresh settings replace 块因 customModelsOnly 门控不得拒绝。
      const r = await store.applyConfigField('app_default', model, 'team-model', {
        selectionKey: 'claude-code',
        cliConfigDir: profileDir,
        requirePickerModelChoice: true,
        actorOpenId: 'ou_owner',
      });
      expect(r).toMatchObject({ ok: true });
      expect(readConfig().model).toBe('team-model');
    } finally {
      if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base;
      else delete process.env.ANTHROPIC_BASE_URL;
      if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
      else delete process.env.ANTHROPIC_AUTH_TOKEN;
      if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox;
      else delete process.env.BOTMUX_SANDBOX;
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('keeps visible /botconfig choices eligible when the backend does not use the custom list', async () => {
    const { store } = await loaded({
      backendType: 'riff', model: 'opus', customModelsOnly: true, customModels: ['gateway/model'],
    });
    const data = store.getConfigCardData('app_default', ['sonnet']);
    expect(data?.modelChoices).toEqual(['sonnet']);

    const model = store.findConfigField('model')!;
    const picker = { selectionKey: 'claude-code', requirePickerModelChoice: true };
    expect(await store.applyConfigField('app_default', model, 'sonnet', picker)).toMatchObject({ ok: true });
    expect(readConfig().model).toBe('sonnet');
  });

  it('assistantGroupChat: an immediate boolean that persists and reaches the live config', async () => {
    const { registry, store } = await loaded({ assistantMode: true });
    const spec = store.findConfigField('assistantGroupChat')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate' });
    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(registry.getBot('app_default').config.assistantGroupChat).toBe(true);
    expect(readConfig().assistantGroupChat).toBe(true);
    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(registry.getBot('app_default').config.assistantGroupChat).not.toBe(true);
  });

  it('sessionHistoryLinkInCard: the /botconfig catalog accepts the card workbench switch', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('sessionHistoryLinkInCard');
    expect(spec).toMatchObject({ key: 'sessionHistoryLinkInCard', kind: 'boolean', effect: 'immediate' });
    expect(spec?.clearable).toBe(false);
    expect((await store.applyConfigField('app_default', spec!, true)).ok).toBe(true);
    expect(registry.getBot('app_default').config.sessionHistoryLinkInCard).toBe(true);
    expect(readConfig().sessionHistoryLinkInCard).toBe(true);
    expect((await store.applyConfigField('app_default', spec!, false)).ok).toBe(true);
    expect(registry.getBot('app_default').config.sessionHistoryLinkInCard).toBeUndefined();
    expect(readConfig().sessionHistoryLinkInCard).toBeUndefined();
  });

  it('piDmReset survives save → reload and clears back to the default', async () => {
    const { registry, store } = await loaded({ cliId: 'pi' });
    const spec = store.findConfigField('piDmReset')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate', clearable: false });

    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().piDmReset).toBe(true);
    expect(registry.getBot('app_default').config.piDmReset).toBe(true);
    const reloaded = registry.loadBotConfigs()[0]!;
    expect(reloaded.piDmReset).toBe(true);
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    expect(registry.getBot('app_default').config.piDmReset).toBe(true);

    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(readConfig().piDmReset).toBeUndefined();
    expect(registry.loadBotConfigs()[0]!.piDmReset).toBeUndefined();
  });

  it('publishes recap revocation to live config before a queued card settlement', async () => {
    const { registry, store, awaySummaryFocusRevocation } = await loaded({ replyCardRecap: true });
    const { noteRecapCard, noteRecapTurnStarted } = await import('../src/core/turn-recap-state.js');
    const events: string[] = [];
    const ds = { session: { sessionId: 'sess-config-race' }, larkAppId: 'app_default' } as any;
    noteRecapTurnStarted(ds, 'turn1');
    const io = {
      enabled: () => registry.getBot('app_default').config.replyCardRecap === true,
      awaySummaryWanted: () => true,
      requestAwaySummary: () => { events.push('request'); },
      locale: () => 'zh' as const,
      readCard: async () => undefined,
      cardId: async () => 'card',
      insert: async () => {},
      replace: async () => {},
      now: () => Date.now(),
      warn: () => {},
    };
    const dispose = awaySummaryFocusRevocation.registerAwaySummaryFocusRevocationHandler(() => {
      events.push('cancel');
      queueMicrotask(() => noteRecapCard(ds, 'turn1', { kind: 'legacy', messageId: 'card1' }, io));
    });
    try {
      await store.applyConfigField('app_default', store.findConfigField('replyCardRecap')!, false);
      await Promise.resolve();
      expect(events).toEqual(['cancel']);
      expect(registry.getBot('app_default').config.replyCardRecap).not.toBe(true);
      expect(readConfig().replyCardRecap).not.toBe(true);
    } finally {
      dispose();
    }
  });

  it.each([
    ['sandbox', { sandbox: 'oncall' }],
    ['credential source', { credentialsSourceDir: '/accounts/b' }],
    ['legacy credential source without cliId', { cliId: undefined, credentialsSourceDir: '/accounts/b' }],
  ])('shows and persists the isolated recap opt-in through /config (%s)', async (_name, isolation) => {
    const { registry, store } = await loaded(isolation);
    const spec = store.findConfigField('replyCardRecap')!;
    const shown = () => store.getConfigCardData('app_default', [])?.booleans
      .find((row: { key: string; on: boolean }) => row.key === 'replyCardRecap')?.on;
    expect(shown()).toBe(false);

    expect(await store.applyConfigField('app_default', spec, true)).toMatchObject({ ok: true });
    expect(readConfig().replyCardRecap).toBe(true);
    expect(registry.getBot('app_default').config.replyCardRecap).toBe(true);
    expect(shown()).toBe(true);

    expect(await store.applyConfigField('app_default', spec, false)).toMatchObject({ ok: true });
    expect(readConfig().replyCardRecap).toBe(false);
    expect(registry.getBot('app_default').config.replyCardRecap).toBe(false);
    expect(shown()).toBe(false);
  });

  it('checks a picker model snapshot inside the file lock before writing effort', async () => {
    const { registry, store } = await loaded({ model: 'opus' });
    const { withFileLock } = await import('../src/utils/file-lock.js');
    let announce!: () => void;
    let release!: () => void;
    const held = new Promise<void>(r => { announce = r; });
    const finished = new Promise<void>(r => { release = r; });
    const holder = withFileLock(configPath, async () => {
      announce();
      await finished;
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      raw[0].model = 'sonnet';
      writeFileSync(configPath, JSON.stringify(raw));
    });
    await held;
    const pending = store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, 'high', { selectionKey: 'claude-code', model: 'opus' });
    release();
    await holder;
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig()).toMatchObject({ model: 'sonnet' });
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it('checks a picker CLI snapshot inside the file lock before writing a model', async () => {
    const { store } = await loaded({ model: 'opus' });
    const { withFileLock } = await import('../src/utils/file-lock.js');
    let announce!: () => void;
    let release!: () => void;
    const held = new Promise<void>(r => { announce = r; });
    const finished = new Promise<void>(r => { release = r; });
    const holder = withFileLock(configPath, async () => {
      announce(); await finished;
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      raw[0].cliId = 'codex'; writeFileSync(configPath, JSON.stringify(raw));
    });
    await held;
    const pending = store.applyConfigField('app_default', store.findConfigField('model')!, 'sonnet', { selectionKey: 'claude-code' });
    release(); await holder;
    expect(await pending).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig()).toMatchObject({ cliId: 'codex', model: 'opus' });
  });

  it('refuses a picker write when the backend loses launch-model support while waiting for the lock', async () => {
    const { registry, store } = await loaded({ model: 'opus' });
    const { withFileLock } = await import('../src/utils/file-lock.js');
    let announce!: () => void;
    let release!: () => void;
    const held = new Promise<void>(r => { announce = r; });
    const finished = new Promise<void>(r => { release = r; });
    const holder = withFileLock(configPath, async () => {
      announce(); await finished;
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      raw[0].backendType = 'riff'; writeFileSync(configPath, JSON.stringify(raw));
    });
    await held;
    const pending = store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, 'high', { selectionKey: 'claude-code', model: 'opus', requireLaunchModelSupport: true });
    release(); await holder;
    expect(await pending).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig()).toMatchObject({ backendType: 'riff', model: 'opus' });
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it.each([false, true])('rechecks picker admin authorization under the lock (registry updated: %s)', async updateRegistry => {
    const { registry, store } = await loaded({ model: 'opus' });
    const { withFileLock } = await import('../src/utils/file-lock.js');
    let announce!: () => void;
    let release!: () => void;
    const held = new Promise<void>(r => { announce = r; });
    const finished = new Promise<void>(r => { release = r; });
    const holder = withFileLock(configPath, async () => {
      announce(); await finished;
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      raw[0].allowedUsers = []; writeFileSync(configPath, JSON.stringify(raw));
      if (updateRegistry) {
        registry.getBot('app_default').config.allowedUsers = [];
        registry.getBot('app_default').resolvedAllowedUsers = [];
      }
    });
    await held;
    const pending = store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, 'high', { selectionKey: 'claude-code', model: 'opus', actorOpenId: 'ou_owner' });
    release(); await holder;
    expect(await pending).toMatchObject({ ok: false, reason: 'config_selection_changed' });
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it('accepts and clears effort for the CLI default model with an exact picker snapshot', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('reasoningEffort')!;
    const precondition = { selectionKey: 'claude-code', model: null };
    expect((await store.applyConfigField('app_default', spec, 'high', precondition)).ok).toBe(true);
    expect(readConfig().reasoningEffort).toBe('high');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('high');
    expect((await store.applyConfigField('app_default', spec, null, precondition)).ok).toBe(true);
    expect(readConfig().reasoningEffort).toBeUndefined();
  });

  it('saves MiniMax effort and requires clearing it before switching to a model without levels', async () => {
    const { registry, store } = await loaded({ cliId: 'minimax', model: 'minimax/MiniMax-M3.1-Flash' });
    const effort = store.findConfigField('reasoningEffort')!;
    expect((await store.applyConfigField('app_default', effort, 'xhigh')).ok).toBe(true);
    expect(readConfig().reasoningEffort).toBe('xhigh');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('xhigh');
    expect(registry.loadBotConfigs()[0].reasoningEffort).toBe('xhigh');
    expect(await store.applyConfigField('app_default', store.findConfigField('model')!, 'minimax/MiniMax-M3'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(readConfig()).toMatchObject({ model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'xhigh' });
    expect((await store.applyConfigField('app_default', effort, null)).ok).toBe(true);
    expect((await store.applyConfigField('app_default', store.findConfigField('model')!, 'minimax/MiniMax-M3')).ok).toBe(true);
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it.each([
    { cliId: 'codex', model: undefined },
    { cliId: 'codex', model: 'gpt-5.5' },
    { cliId: 'claude-code', model: undefined },
    { cliId: 'claude-code', model: 'opus' },
  ])('requires explicit effort clearing before switching $cliId / $model to MiniMax', async entry => {
    const { registry, store } = await loaded({ ...entry, reasoningEffort: 'high' });
    const cli = store.findConfigField('cli')!;
    const before = readFileSync(configPath, 'utf8');
    expect(await store.applyConfigField('app_default', cli, 'minimax'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_default').config).toMatchObject({ cliId: entry.cliId, reasoningEffort: 'high' });
    expect(registry.loadBotConfigs()[0]).toMatchObject({ cliId: entry.cliId, reasoningEffort: 'high' });

    expect((await store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, null)).ok).toBe(true);
    expect((await store.applyConfigField('app_default', cli, 'minimax')).ok).toBe(true);
    expect(readConfig().cliId).toBe('minimax');
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.cliId).toBe('minimax');
    expect(registry.loadBotConfigs()[0].reasoningEffort).toBeUndefined();
  });

  it('preserves a compatible effort when switching CLI to MiniMax', async () => {
    const { registry, store } = await loaded({ model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'high' });
    expect((await store.applyConfigField('app_default', store.findConfigField('cli')!, 'minimax')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'minimax', reasoningEffort: 'high' });
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('high');
    expect(registry.loadBotConfigs()[0].reasoningEffort).toBe('high');
  });

  it('does not treat a compatible effort as validation of a retained model when leaving MiniMax', async () => {
    const model = 'minimax/MiniMax-M3.1-Flash';
    const { registry, store } = await loaded({ cliId: 'minimax', model, reasoningEffort: 'high' });
    expect((await store.applyConfigField('app_default', store.findConfigField('cli')!, 'codex')).ok).toBe(true);
    // CLI switching retains the old model. Codex's unknown-model effort
    // fallback permits high; it does not establish that Codex can run this model.
    expect(readConfig()).toMatchObject({ cliId: 'codex', model, reasoningEffort: 'high' });
    expect(registry.loadBotConfigs()[0]).toMatchObject({ cliId: 'codex', model, reasoningEffort: 'high' });
  });

  it.each([undefined, 'minimax/MiniMax-M3', 'other/MiniMax-M3.1-Flash'])('rejects MiniMax effort for an unverified model %s without persisting it', async model => {
    const { store } = await loaded({ cliId: 'minimax', model });
    expect(await store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, 'xhigh'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(readConfig().reasoningEffort).toBeUndefined();
  });

  it('defaults owner group follow off and round-trips opt-in settings through persistence and hot config', async () => {
    const { registry, store } = await loaded();
    expect(registry.getBot('app_default').config.ownerGroupFollow).toBeUndefined();
    const spec = store.findConfigField('ownerGroupFollow')!;
    const parsed = store.coerceConfigValue(spec, '{"enabled":true,"excludeChatIds":["oc_skip"]}');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('coercion failed');
    expect((await store.applyConfigField('app_default', spec, parsed.value)).ok).toBe(true);
    expect(registry.getBot('app_default').config.ownerGroupFollow).toEqual({ enabled: true, excludeChatIds: ['oc_skip'] });
    expect(readConfig().ownerGroupFollow).toEqual({ enabled: true, excludeChatIds: ['oc_skip'] });
    expect((await store.applyConfigField('app_default', spec, { enabled: 'true' })).ok).toBe(false);
    expect(readConfig().ownerGroupFollow.enabled).toBe(true);
    expect((await store.applyConfigField('app_default', spec, { enabled: false })).ok).toBe(true);
    expect(readConfig().ownerGroupFollow).toBeUndefined();
    expect(registry.getBot('app_default').config.ownerGroupFollow).toBeUndefined();
  });

  it('does not enable owner group follow from malformed disk configuration', async () => {
    const { registry } = await loaded({ ownerGroupFollow: { enabled: 'true' } });
    expect(registry.getBot('app_default').config.ownerGroupFollow).toBeUndefined();
  });

  it('round-trips envPolicy through shared CLI coercion, file parsing, persistence and memory', async () => {
    const { registry, store } = await loaded({ envPolicy: { mode: 'strict', inherit: ['HTTPS_PROXY'] } });
    const spec = store.findConfigField('envPolicy')!;
    expect(spec.effect).toBe('next-session');
    const coerced = store.coerceConfigValue(spec, '{"mode":"strict","inherit":["NODE_EXTRA_CA_CERTS","HTTPS_PROXY","HTTPS_PROXY"]}');
    expect(coerced.ok).toBe(true);
    if (!coerced.ok) return;
    expect((await store.applyConfigField('app_default', spec, coerced.value)).ok).toBe(true);
    const saved = readConfig().envPolicy;
    expect(saved).toEqual({ mode: 'strict', inherit: ['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS'] });
    expect(registry.getBot('app_default').config.envPolicy).toEqual(saved);
    expect(registry.loadBotConfigs()[0]!.envPolicy).toEqual(saved);
    expect((await store.applyConfigField('app_default', spec, { mode: 'strict', inherit: ['BOTMUX_OWNER_OPEN_ID'] })).ok).toBe(false);
    expect(readConfig().envPolicy).toEqual(saved);
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig().envPolicy).toBeUndefined();
    expect(registry.getBot('app_default').config.envPolicy).toBeUndefined();
  });
  it('rejects a malformed strict file policy instead of falling back to inherited credentials', async () => {
    writeConfig({ envPolicy: { mode: 'strict', inherit: ['*'] } });
    const { registry } = await freshModules();
    expect(() => registry.loadBotConfigs()).toThrow('permitted environment variable names');
  });

  it('zero injection is per-bot, preserves reply preferences, and refuses unsupported CLI changes', async () => {
    const { registry, store } = await loaded({ cliId: 'codex', replyDelivery: 'send' });
    const spec = store.findConfigField('promptInjection')!;
    expect((await store.applyConfigField('app_default', spec, 'none')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ promptInjection: 'none', replyDelivery: 'send' });
    const { effectiveReplyDelivery } = await import('../src/core/reply-delivery.js');
    expect(effectiveReplyDelivery('app_default', 'codex')).toBe('transcript');
    // An unconfigured codex bot defaults to send; turning zero injection off
    // below must still land on app_default's explicit send.
    registry.registerBot({ larkAppId: 'plain', larkAppSecret: 's', cliId: 'codex' });
    expect(effectiveReplyDelivery('plain', 'codex')).toBe('send');
    const cli = store.findConfigField('cli')!;
    const changed = await store.applyConfigField('app_default', cli, 'opencode');
    expect(changed).toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
    expect(readConfig().cliId).toBe('codex');
    expect((await store.applyConfigField('app_default', spec, 'default')).ok).toBe(true);
    expect(effectiveReplyDelivery('app_default', 'codex')).toBe('send');
    expect(readConfig().replyDelivery).toBe('send');
  });

  it.each([
    ['codex', { id: 'vendor-codex', executable: '/opt/bin/vendor-codex' }, 'kimi'],
    ['kimi', { id: 'codem', displayName: 'CodeM', executable: '/opt/bin/codem-wrapper' }, 'codex'],
  ] as const)('/config cli switch %s -> %s drops the stranded structured runtime on disk and in memory', async (fromCli, runtime, toCli) => {
    const { registry, store } = await loaded({
      cliId: fromCli,
      cliRuntime: { ...runtime, update: { provider: 'none' } },
      cliPathOverride: runtime.executable,
    });
    const changed = await store.applyConfigField('app_default', store.findConfigField('cli')!, toCli);
    expect(changed).toMatchObject({ ok: true });
    // Disk: descriptor and its equal downgrade shadow are both gone.
    expect(readConfig()).toMatchObject({ cliId: toCli });
    expect(readConfig().cliRuntime).toBeUndefined();
    expect(readConfig().cliPathOverride).toBeUndefined();
    // Memory config must match the persisted generation (new sessions read it).
    const live = registry.getBot('app_default').config;
    expect(live.cliRuntime).toBeUndefined();
    expect(live.cliPathOverride).toBeUndefined();
    // A fresh reload accepts the next generation instead of running one
    // family's binary under the other family's interaction contract.
    expect(() => registry.loadBotConfigs()).not.toThrow();
  });

  it('publishes the complete CLI selection to a registry replaced during rename', async () => {
    const runtime = { id: 'vendor-codex', executable: '/opt/bin/vendor-codex' } as const;
    const { registry, store } = await loaded({
      cliId: 'codex', cliRuntime: { ...runtime, update: { provider: 'none' } }, cliPathOverride: runtime.executable,
    });
    const oldConfig = registry.getBot('app_default').config;
    const actualRename = fsp.rename;
    let replacedByReload = false;
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (!replacedByReload && String(newPath) === configPath) {
        registry.loadBotConfigs().forEach((cfg: any) => registry.registerBot(cfg));
        replacedByReload = registry.getBot('app_default').config !== oldConfig;
      }
      return actualRename(oldPath, newPath);
    });
    try {
      expect(await store.applyConfigField('app_default', store.findConfigField('cli')!, 'kimi'))
        .toMatchObject({ ok: true });
    } finally {
      renameSpy.mockRestore();
    }
    expect(replacedByReload).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'kimi' });
    const live = registry.getBot('app_default').config;
    expect(live).toMatchObject({ cliId: 'kimi' });
    expect(live.cliRuntime).toBeUndefined();
    expect(live.cliPathOverride).toBeUndefined();
  });

  it.each([
    ['codex', { id: 'vendor-codex', executable: '/opt/bin/vendor-codex' }],
    ['kimi', { id: 'codem', displayName: 'CodeM', executable: '/opt/bin/codem-wrapper' }],
  ] as const)('/config cli re-selecting the same %s family preserves its structured runtime', async (cliId, runtime) => {
    const { store } = await loaded({
      cliId,
      cliRuntime: { ...runtime, update: { provider: 'none' } },
      cliPathOverride: runtime.executable,
    });
    const changed = await store.applyConfigField('app_default', store.findConfigField('cli')!, cliId);
    expect(changed).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({
      cliId,
      cliRuntime: expect.objectContaining({ id: runtime.id }),
      cliPathOverride: runtime.executable,
    });
  });

  it('/config cli switch keeps an unrelated legacy cliPathOverride but clears a switch to an unsupported adapter', async () => {
    // Legacy raw paths predate structured runtimes and are deliberately not
    // scoped to an adapter family — same parity as setup edits.
    {
      const { store } = await loaded({ cliId: 'codex', cliPathOverride: '/opt/legacy-router' });
      const changed = await store.applyConfigField('app_default', store.findConfigField('cli')!, 'kimi');
      expect(changed).toMatchObject({ ok: true });
      expect(readConfig()).toMatchObject({ cliId: 'kimi', cliPathOverride: '/opt/legacy-router' });
      expect(readConfig().cliRuntime).toBeUndefined();
    }
    // Structured runtime + switch to an adapter that has no runtime support:
    // the descriptor is cleared, so the next generation reloads instead of
    // failing the whole bots.json parse.
    {
      const { registry, store } = await loaded({
        cliId: 'codex',
        cliRuntime: { id: 'vendor-codex', executable: '/opt/bin/vendor-codex' },
        cliPathOverride: '/opt/bin/vendor-codex',
      });
      const changed = await store.applyConfigField('app_default', store.findConfigField('cli')!, 'claude-code');
      expect(changed).toMatchObject({ ok: true });
      expect(readConfig()).toMatchObject({ cliId: 'claude-code' });
      expect(readConfig().cliRuntime).toBeUndefined();
      expect(readConfig().cliPathOverride).toBeUndefined();
      expect(() => registry.loadBotConfigs()).not.toThrow();
    }
  });

  it.each(['traex', 'coco', 'hermes', 'mtr', 'pi', 'oh-my-pi', 'ebsd', 'grok'])('enables zero injection for %s using its final-reply capability', async (cliId) => {
    const { store } = await loaded({ cliId, replyDelivery: 'send' });
    expect((await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'none')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ promptInjection: 'none', replyDelivery: 'send' });
    const { effectiveReplyDelivery } = await import('../src/core/reply-delivery.js');
    expect(effectiveReplyDelivery('app_default', cliId)).toBe('transcript');
  });

  it('saves an unrelated field while preserving an unrecognized model/effort pair on disk', async () => {
    const model = 'grok-uncatalogued';
    const { registry, store } = await loaded({ cliId: 'grok', model, reasoningEffort: 'xhigh' });
    const registered = registry.getBot('app_default').config;
    expect(registered.reasoningEffort).toBeUndefined();

    const field = store.findConfigField('promptInjection')!;
    expect(await store.applyConfigField('app_default', field, 'none')).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ cliId: 'grok', model, reasoningEffort: 'xhigh', promptInjection: 'none' });
    expect(registered.promptInjection).toBe('none');
    expect(registered.reasoningEffort).toBeUndefined();
    expect(registry.loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();

    const persisted = readFileSync(configPath, 'utf8');
    expect(await store.applyConfigField('app_default', store.findConfigField('reasoningEffort')!, 'xhigh'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(await store.applyConfigField('app_default', store.findConfigField('model')!, 'another-uncatalogued-model'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(readFileSync(configPath, 'utf8')).toBe(persisted);
    expect(registered.model).toBe(model);
    expect(registered.reasoningEffort).toBeUndefined();
  });

  it.each(['grok-4.7', 'grok-4.7-build-fast'])('toggles zero injection without dropping %s xhigh', async model => {
    const { registry, store } = await loaded({ cliId: 'grok', model, reasoningEffort: 'xhigh', replyDelivery: 'send', backendType: 'tmux' });
    const zero = store.findConfigField('promptInjection')!;
    expect(await store.applyConfigField('app_default', zero, 'none')).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ model, reasoningEffort: 'xhigh', promptInjection: 'none', replyDelivery: 'send' });
    expect(registry.getBot('app_default').config).toMatchObject({ model, reasoningEffort: 'xhigh', promptInjection: 'none' });
    expect(registry.loadBotConfigs()[0]).toMatchObject({ model, reasoningEffort: 'xhigh', promptInjection: 'none' });
    const { effectiveReplyDelivery } = await import('../src/core/reply-delivery.js');
    expect(effectiveReplyDelivery('app_default', 'grok')).toBe('transcript');

    expect(await store.applyConfigField('app_default', zero, 'default')).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ model, reasoningEffort: 'xhigh', promptInjection: 'default' });
    expect(effectiveReplyDelivery('app_default', 'grok')).toBe('send');
  });

  it.each(['codex', 'traex'])('supports zero injection with local %s RPC input', async (cliId) => {
    const { store } = await loaded({ cliId, codexRpcInput: true });
    expect((await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'none')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ promptInjection: 'none', codexRpcInput: true });
  });

  it('judges zero injection on the effective backend (daemon default when not overridden)', async () => {
    process.env.BACKEND_TYPE = 'zmx';
    try {
      // antigravity zero injection cannot run on zmx; with no override the session uses it.
      const { store } = await loaded({ cliId: 'antigravity' });
      const zero = store.findConfigField('promptInjection')!;
      expect(await store.applyConfigField('app_default', zero, 'none'))
        .toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
      const backend = store.findConfigField('backendType')!;
      expect((await store.applyConfigField('app_default', backend, 'tmux')).ok).toBe(true);
      expect((await store.applyConfigField('app_default', zero, 'none')).ok).toBe(true);
      // Clearing the override falls back to zmx: refused while zero injection is on.
      expect(await store.applyConfigField('app_default', backend, null))
        .toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
      expect(readConfig().backendType).toBe('tmux');
    } finally {
      delete process.env.BACKEND_TYPE;
    }
  });

  it('/config set backendType accepts hc and persists it, and still rejects names that are not backends', async () => {
    const { registry, store } = await loaded({ cliId: 'claude-code' });
    const backend = store.findConfigField('backendType')!;
    expect(store.coerceConfigValue(backend, 'herdr-core')).toEqual({ ok: false, reason: 'invalid_enum' });
    const coerced = store.coerceConfigValue(backend, 'HC');
    expect(coerced).toEqual({ ok: true, value: 'hc' });
    expect((await store.applyConfigField('app_default', backend, coerced.ok ? coerced.value : undefined)).ok).toBe(true);
    expect(readConfig().backendType).toBe('hc');
    expect(registry.getBot('app_default').config.backendType).toBe('hc');
  });

  it('defaults hc Herdr tabs off and round-trips the opt-in through live config and reload', async () => {
    const { registry, store } = await loaded({ backendType: 'hc' });
    const tabs = store.findConfigField('hcHerdrTabs')!;
    expect(registry.getBot('app_default').config.hcHerdrTabs).toBeUndefined();

    expect(await store.applyConfigField('app_default', tabs, true)).toMatchObject({ ok: true });
    expect(readConfig().hcHerdrTabs).toBe(true);
    expect(registry.getBot('app_default').config.hcHerdrTabs).toBe(true);
    expect(registry.loadBotConfigs()[0]?.hcHerdrTabs).toBe(true);

    expect(await store.applyConfigField('app_default', tabs, false)).toMatchObject({ ok: true });
    expect(readConfig()).not.toHaveProperty('hcHerdrTabs');
    expect(registry.getBot('app_default').config.hcHerdrTabs).toBeUndefined();
    expect(registry.loadBotConfigs()[0]?.hcHerdrTabs).toBeUndefined();
  });

  it('pairs a remote daemon default back to pty for a local CLI, as spawning does', async () => {
    process.env.BACKEND_TYPE = 'riff';
    try {
      // claude-code never spawns on riff: the pairing resolves it to pty, which supports zero injection.
      const { store } = await loaded({ cliId: 'claude-code' });
      expect((await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'none')).ok).toBe(true);
      // Runtime prompt construction agrees with the accepted write.
      const { zeroPromptInjectionForBot } = await import('../src/core/prompt-injection.js');
      expect(zeroPromptInjectionForBot('app_default')).toBe(true);
    } finally {
      delete process.env.BACKEND_TYPE;
    }
  });

  it('treats a stale remote backend override on a local CLI the way spawning does', async () => {
    // e.g. left over after switching away from a remote CLI: spawn pairs it back to local.
    const { store } = await loaded({ cliId: 'claude-code', backendType: 'riff', replyDelivery: 'send' });
    expect((await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'none')).ok).toBe(true);
    const { zeroPromptInjectionForBot } = await import('../src/core/prompt-injection.js');
    expect(zeroPromptInjectionForBot('app_default')).toBe(true);
    const { effectiveReplyDelivery } = await import('../src/core/reply-delivery.js');
    expect(effectiveReplyDelivery('app_default', 'claude-code')).toBe('transcript');
  });

  it('rejects zero injection without automatic reply support', async () => {
    const { store } = await loaded({ cliId: 'opencode' });
    expect(await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'none'))
      .toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
    expect(readConfig().promptInjection).toBeUndefined();
  });

  it.each([undefined, 'reject', 'trusted-egress'])('network policy with proxyMode %s persists atomically; clear restores legacy network', async proxyMode => {
    const { registry, store } = await loaded({ sandbox: true, backendType: 'tmux', sandboxNetwork: false });
    const spec = store.findConfigField('sandboxNetworkPolicy')!;
    const policy = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' }, ...(proxyMode !== undefined ? { proxyMode } : {}) };
    expect(store.coerceConfigValue(spec, JSON.stringify(policy))).toMatchObject({ ok: true, value: policy });
    expect(store.coerceConfigValue(spec, JSON.stringify({ ...policy, public: { mode: 'allowlist', rules: [{ cidr: 'example.org' }] } }))).toMatchObject({ ok: false });
    // Linux-only runtime support is a deliberate gate, not a silent no-op.
    if (process.platform !== 'linux') {
      expect(await store.applyConfigField('app_default', spec, policy)).toMatchObject({ ok: false });
      expect(readConfig()).not.toHaveProperty('sandboxNetworkPolicy');
      return;
    }
    expect((await store.applyConfigField('app_default', spec, policy)).ok).toBe(true);
    expect(readConfig().sandboxNetworkPolicy).toEqual(policy);
    expect(registry.getBot('app_default').config.sandboxNetworkPolicy).toEqual(policy);
    expect(await store.applyConfigField('app_default', store.findConfigField('backendType')!, 'riff')).toMatchObject({ ok: false });
    expect(readConfig().backendType).toBe('tmux');
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('sandboxNetworkPolicy');
    expect(readConfig().sandboxNetwork).toBe(false);
  });

  it.runIf(process.platform === 'linux')('judges a network policy on the backend new sessions launch on (daemon default when not overridden)', async () => {
    const policy = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' }, dnsServers: ['10.0.0.53'] };
    // No override: new sessions run on the daemon default (tmux), which supports
    // the controlled oncall launch wrapper just like hc.
    {
      const { store } = await loaded({ sandbox: true });
      expect((await store.applyConfigField('app_default', store.findConfigField('sandboxNetworkPolicy')!, policy)).ok).toBe(true);
      expect(readConfig().sandboxNetworkPolicy).toEqual(policy);
    }
    process.env.BACKEND_TYPE = 'pty';
    try {
      const { store } = await loaded({ sandbox: true });
      expect((await store.applyConfigField('app_default', store.findConfigField('sandboxNetworkPolicy')!, policy)).ok).toBe(true);
      expect(readConfig().sandboxNetworkPolicy).toEqual(policy);
    } finally {
      delete process.env.BACKEND_TYPE;
    }
  });

  it.runIf(process.platform === 'linux')('reconciles CLI and daemon-default backend when judging a network policy', async () => {
    const policy = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' }, dnsServers: ['10.0.0.53'] };
    // A remote CLI dictates its own backend even without an override: the save
    // is refused and the message names that backend.
    {
      const { store } = await loaded({ sandbox: true, cliId: 'riff' });
      const result = await store.applyConfigField('app_default', store.findConfigField('sandboxNetworkPolicy')!, policy);
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('riff') });
      expect(readConfig()).not.toHaveProperty('sandboxNetworkPolicy');
    }
    // A local CLI on a daemon whose default backend is remote is paired back
    // onto the local tmux default, so the policy is valid and saving succeeds.
    process.env.BACKEND_TYPE = 'riff';
    try {
      const { store } = await loaded({ sandbox: true, cliId: 'claude-code' });
      expect((await store.applyConfigField('app_default', store.findConfigField('sandboxNetworkPolicy')!, policy)).ok).toBe(true);
      expect(readConfig().sandboxNetworkPolicy).toEqual(policy);
    } finally {
      delete process.env.BACKEND_TYPE;
    }
  });

  it('CONFIG_FIELDS have unique keys and include allowedUsers', async () => {
    const { store } = await freshModules();
    const keys = store.CONFIG_FIELDS.map(f => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('allowedUsers');
    expect(keys).toContain('model');
    expect(keys).not.toContain('repoPickerMode');
    expect(keys).toContain('skills');
    expect(keys).toContain('silentTurnReactions');
    expect(keys).toContain('codexAppCleanInput');
    expect(keys).toContain('feedback');
    expect(keys).toContain('showReplyTiming');
    expect(keys).toContain('cardActionAckTimeoutMs');
    expect(keys).toContain('herdr');
    // Executable sessionTag paths and their switch are Dashboard/bots.json only.
    expect(keys).not.toContain('sessionTag');
    expect(store.findConfigField('sessionTag')).toBeUndefined();
  });

  it('strictly normalizes the herdr JSON field and clears an empty block', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('herdr')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'next-session', clearable: true });
    // 合法块：trim 文本、保留枚举与 chatTypes。
    const ok = store.coerceConfigValue(spec, JSON.stringify({
      sessionName: ' default ',
      placement: 'split',
      workspace: '  ',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group'],
    }));
    expect(ok).toEqual({
      ok: true,
      value: { sessionName: 'default', placement: 'split', tab: '3', splitDirection: 'right', chatTypes: ['group'] },
    });
    expect((await store.applyConfigField('app_default', spec, (ok as any).value)).ok).toBe(true);
    expect(readConfig().herdr).toEqual({ sessionName: 'default', placement: 'split', tab: '3', splitDirection: 'right', chatTypes: ['group'] });
    expect(registry.getBot('app_default').config.herdr).toEqual(readConfig().herdr);
    // 非法 placement / 未知字段 / 错误类型显式拒绝（不静默剔除），且不动已落盘配置。
    for (const bad of [
      { placement: 'nope' },
      { session: 'default' },
      { sessionName: 3 },
      { chatTypes: ['group', 'x'] },
      [1, 2],
    ]) {
      const rejected = store.coerceConfigValue(spec, JSON.stringify(bad));
      expect(rejected.ok, JSON.stringify(bad)).toBe(false);
      expect((rejected as any).reason).toContain('invalid_herdr_config');
    }
    expect(readConfig().herdr).toBeDefined();
    // chatTypes 重复值与 bots.json/env 门一致：去重接受，不报错。
    const dup = store.coerceConfigValue(spec, JSON.stringify({
      sessionName: 'default', chatTypes: ['group', 'group', 'p2p'],
    }));
    expect(dup).toEqual({ ok: true, value: { sessionName: 'default', chatTypes: ['group', 'p2p'] } });
    // 空对象归一为 null：applyConfigField 删除整个 herdr 键。
    const empty = store.coerceConfigValue(spec, '{}');
    expect(empty).toEqual({ ok: true, value: null });
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('herdr');
    expect(registry.getBot('app_default').config.herdr).toBeUndefined();
  });

  it('rejects an inert herdr block through the shared /config coerce path too', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('herdr')!;
    // IM /config set 与 Dashboard 共用 coerceConfigValue：无 sessionName/placement
    // 时只填子字段必须拒绝，不能存出「零效果」块。
    for (const raw of [{ tab: '3' }, { workspace: 'w' }, { splitDirection: 'down' }, { chatTypes: ['group'] }]) {
      const r = store.coerceConfigValue(spec, JSON.stringify(raw));
      expect(r.ok, JSON.stringify(raw)).toBe(false);
      expect((r as any).reason).toContain('invalid_herdr_config');
    }
    // env 已提供 placement 时，只覆盖 tab 的部分块合法（字段级叠加）。
    const cfg = (await import('../src/config.js')).config.daemon as { herdr?: unknown };
    const prev = cfg.herdr;
    cfg.herdr = { placement: 'split' };
    try {
      expect(store.coerceConfigValue(spec, JSON.stringify({ tab: '3' }))).toEqual({ ok: true, value: { tab: '3' } });
    } finally {
      if (prev === undefined) delete cfg.herdr; else cfg.herdr = prev;
    }
  });

  it('keeps the strict herdr field list in parity with the normalizer', async () => {
    const { store } = await loaded();
    const types = await import('../src/adapters/backend/types.js');
    const spec = store.findConfigField('herdr')!;
    const allFields = types.normalizeHerdrBackendConfig({
      sessionName: 'default', placement: 'split', workspace: 'w', tab: 't',
      splitDirection: 'right', chatTypes: ['group', 'p2p'],
    });
    // 严格门字段表必须与归一器实际接受的键完全一致：漏一个就会把新字段当
    // 未知字段拒绝（或两边语义分叉）。
    expect([...store.HERDR_FIELD_NAMES].sort()).toEqual(Object.keys(allFields).sort());
    // 每个字段单独传入都能被严格门识别为已知字段（不报「不是可识别字段」）。
    for (const key of store.HERDR_FIELD_NAMES) {
      const value = key === 'placement' ? 'workspace'
        : key === 'splitDirection' ? 'right'
        : key === 'chatTypes' ? ['group']
        : key === 'sessionName' ? 's' : 'x';
      const r = store.coerceConfigValue(spec, JSON.stringify({ [key]: value }));
      if (r.ok === false) expect(r.reason).not.toContain('不是可识别字段');
    }
    void spec;
  });

  it('strictly normalizes feedback JSON through the shared config field', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('feedback')!;
    expect(store.coerceConfigValue(spec, '{"enabled":true}')).toMatchObject({
      ok: true,
      value: { enabled: true, audience: 'requester' },
    });
    expect(store.coerceConfigValue(spec, '{"enabled":true,"audience":"all"}')).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('keeps an explicit buttonAlign left on the bot layer so it can override a team right', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('feedback')!;
    const team = { enabled: true, buttonAlign: 'right' } as const;
    const stored = (raw: string) => {
      const result = store.coerceConfigValue(spec, raw);
      expect(result.ok).toBe(true);
      return (result as { ok: true; value: unknown }).value as FeedbackPolicyLayer;
    };

    const explicitLeft = stored('{"enabled":true,"buttonAlign":"left"}');
    expect(explicitLeft.buttonAlign).toBe('left');
    const effective = resolveEffectiveFeedbackPolicy({ team, bot: explicitLeft })!;
    expect(effective.enabled).toBe(true);
    expect('buttonAlign' in effective).toBe(false);

    // No buttonAlign on the bot layer: the team value is inherited.
    const unset = stored('{"enabled":true}');
    expect('buttonAlign' in unset).toBe(false);
    expect(resolveEffectiveFeedbackPolicy({ team, bot: unset })?.buttonAlign).toBe('right');

    expect(stored('{"enabled":true,"buttonAlign":"right"}').buttonAlign).toBe('right');
    expect(store.coerceConfigValue(spec, '{"enabled":true,"buttonAlign":"center"}')).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('keeps an explicit buttonPlacement standalone on the bot layer so it can override a team footer', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('feedback')!;
    const team = { enabled: true, buttonPlacement: 'footer' } as const;
    const stored = (raw: string) => {
      const result = store.coerceConfigValue(spec, raw);
      expect(result.ok).toBe(true);
      return (result as { ok: true; value: unknown }).value as FeedbackPolicyLayer;
    };

    const explicitStandalone = stored('{"enabled":true,"buttonPlacement":"standalone"}');
    expect(explicitStandalone.buttonPlacement).toBe('standalone');
    const effective = resolveEffectiveFeedbackPolicy({ team, bot: explicitStandalone })!;
    expect(effective.enabled).toBe(true);
    expect('buttonPlacement' in effective).toBe(false);

    const unset = stored('{"enabled":true}');
    expect('buttonPlacement' in unset).toBe(false);
    expect(resolveEffectiveFeedbackPolicy({ team, bot: unset })?.buttonPlacement).toBe('footer');

    expect(stored('{"enabled":true,"buttonPlacement":"footer"}').buttonPlacement).toBe('footer');
    expect(store.coerceConfigValue(spec, '{"enabled":true,"buttonPlacement":"inline"}')).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('keeps an explicit buttonVariant button on the bot layer so it can override a plain team policy', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('feedback')!;
    const team = { enabled: true, buttonVariant: 'plain' } as const;
    const stored = (raw: string) => {
      const result = store.coerceConfigValue(spec, raw);
      expect(result.ok).toBe(true);
      return (result as { ok: true; value: unknown }).value as FeedbackPolicyLayer;
    };

    const explicitButton = stored('{"enabled":true,"buttonVariant":"button"}');
    expect(explicitButton.buttonVariant).toBe('button');
    expect('buttonVariant' in resolveEffectiveFeedbackPolicy({ team, bot: explicitButton })!).toBe(false);
    const unset = stored('{"enabled":true}');
    expect('buttonVariant' in unset).toBe(false);
    expect(resolveEffectiveFeedbackPolicy({ team, bot: unset })?.buttonVariant).toBe('plain');

    const withIcons = stored('{"enabled":true,"buttonVariant":"plain","visibleSemantics":["positive","negative"],"buttons":[{"key":"good","label":"好","semantic":"positive","icon":"thumbsup_outlined","color":"green"},{"key":"bad","label":"不好","semantic":"negative"}]}');
    expect(withIcons.buttonVariant).toBe('plain');
    expect(withIcons.buttons?.[0]).toMatchObject({ icon: 'thumbsup_outlined', color: 'green' });
    expect(store.coerceConfigValue(spec, '{"enabled":true,"buttonVariant":"flat"}')).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('persists presentation rules through the config store and reloads the same policy', async () => {
    const { registry, store } = await loaded({ feedback: { enabled: true } });
    const spec = store.findConfigField('feedbackPresentation')!;
    const input = { default: { enabled: false }, rules: [
      { id: 'example', match: { chatId: 'chat-example' }, enabled: true, rounds: [1, 3], templateId: 'compact' },
    ] };
    const coerced = store.coerceConfigValue(spec, JSON.stringify(input));
    if (!coerced.ok) throw new Error(coerced.reason);
    expect((await store.applyConfigField('app_default', spec, coerced.value)).ok).toBe(true);
    expect(readConfig().feedbackPresentation).toEqual(input);
    expect(registry.getBot('app_default').config.feedbackPresentation).toEqual(input);
    expect(registry.loadBotConfigs()[0].feedbackPresentation).toEqual(input);
    expect(readConfig().feedback).toEqual({ enabled: true });
    expect(store.coerceConfigValue(spec, '{"default":{"buttons":[]}}')).toMatchObject({ ok: false });
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(registry.loadBotConfigs()[0].feedbackPresentation).toBeUndefined();
  });

  it('rejects direct invalid presentation writes without corrupting the reloadable config', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('feedbackPresentation')!;
    const before = readConfig();
    const result = await store.applyConfigField('app_default', spec, { default: { rounds: [0] } });
    expect(result.ok).toBe(false);
    expect(readConfig()).toEqual(before);
    expect(registry.loadBotConfigs()[0].feedbackPresentation).toBeUndefined();
  });

  it('hot-updates sender email hiding through botconfig and reloads it', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    const spec = store.findConfigField('senderTagHideEmail')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate' });
    expect(store.coerceConfigValue(spec, 'on')).toEqual({ ok: true, value: true });
    expect(store.coerceConfigValue(spec, 'off')).toEqual({ ok: true, value: false });
    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(registry.getBot('app_default').config.senderTagHideEmail).toBe(true);
    expect(registry.loadBotConfigs()[0].senderTagHideEmail).toBe(true);
    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('senderTagHideEmail');
    expect(registry.loadBotConfigs()[0].senderTagHideEmail).toBeUndefined();
  });

  it('defaults Codex capacity recovery off and round-trips its explicit opt-in', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    expect(registry.getBot('app_default').config.codexCapacityRecovery).not.toBe(true);
    const spec = store.findConfigField('codexCapacityRecovery')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate', clearable: true });
    expect(store.coerceConfigValue(spec, 'on')).toEqual({ ok: true, value: true });
    expect(store.coerceConfigValue(spec, 'off')).toEqual({ ok: true, value: false });
    expect(store.coerceConfigValue(spec, 'sometimes').ok).toBe(false);
    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().codexCapacityRecovery).toBe(true);
    expect(registry.getBot('app_default').config.codexCapacityRecovery).toBe(true);
    expect(registry.loadBotConfigs()[0].codexCapacityRecovery).toBe(true);
    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(registry.getBot('app_default').config.codexCapacityRecovery).not.toBe(true);
    expect(registry.loadBotConfigs()[0].codexCapacityRecovery).not.toBe(true);
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig().codexCapacityRecovery).toBeUndefined();
    expect(registry.getBot('app_default').config.codexCapacityRecovery).toBeUndefined();
  });

  it('exposes listener-only transient recovery to botconfig and configuration snapshots', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    expect(registry.getBot('app_default').config.codexListenerTransientRecovery).toBeUndefined();
    const spec = store.findConfigField('codexListenerTransientRecovery')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate', clearable: true });
    expect(store.getConfigSnapshot('app_default')).toMatchObject({ ok: true,
      rows: expect.arrayContaining([{ key: spec.key, value: 'off', effect: 'immediate' }]) });
    expect(store.coerceConfigValue(spec, 'on')).toEqual({ ok: true, value: true });
    expect(store.coerceConfigValue(spec, 'off')).toEqual({ ok: true, value: false });
    expect(store.coerceConfigValue(spec, 'sometimes').ok).toBe(false);
    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().codexListenerTransientRecovery).toBe(true);
    expect(registry.getBot('app_default').config.codexListenerTransientRecovery).toBe(true);
    expect(store.getConfigSnapshot('app_default')).toMatchObject({ ok: true,
      rows: expect.arrayContaining([{ key: spec.key, value: 'on', effect: 'immediate' }]) });
    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(registry.getBot('app_default').config.codexListenerTransientRecovery).not.toBe(true);
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig().codexListenerTransientRecovery).toBeUndefined();
    expect(registry.getBot('app_default').config.codexListenerTransientRecovery).toBeUndefined();
  });

  it('defaults the delivered-final failure-notice opt-in off and round-trips only an explicit true', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    expect(registry.getBot('app_default').config.suppressDeliveredFinalFailureNotice).toBeUndefined();
    const spec = store.findConfigField('suppressDeliveredFinalFailureNotice')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'next-session', clearable: true });
    expect(spec.defaultOn).toBeUndefined();
    expect(spec.hint).toContain('实验性');
    expect(spec.hint).toContain('默认 off');
    expect(store.coerceConfigValue(spec, 'on')).toEqual({ ok: true, value: true });
    expect(store.coerceConfigValue(spec, 'off')).toEqual({ ok: true, value: false });
    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().suppressDeliveredFinalFailureNotice).toBe(true);
    expect(registry.getBot('app_default').config.suppressDeliveredFinalFailureNotice).toBe(true);
    expect(registry.loadBotConfigs()[0].suppressDeliveredFinalFailureNotice).toBe(true);
    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('suppressDeliveredFinalFailureNotice');
    expect(registry.getBot('app_default').config.suppressDeliveredFinalFailureNotice).toBeUndefined();
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('suppressDeliveredFinalFailureNotice');
  });

  it.each(['true', 1, 'on'])('does not enable the delivered-final opt-in from a non-boolean bots.json value (%s)', async raw => {
    const { registry } = await loaded({ cliId: 'codex', suppressDeliveredFinalFailureNotice: raw });
    expect(registry.getBot('app_default').config.suppressDeliveredFinalFailureNotice).toBeUndefined();
  });

  it('normalizes noProgressNotify JSON and rejects out-of-range or unknown fields', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('noProgressNotify')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });
    expect(store.coerceConfigValue(spec, '{}')).toEqual({ ok: true, value: { enabled: true } });
    expect(store.coerceConfigValue(spec, '{"enabled":false}')).toEqual({ ok: true, value: { enabled: false } });
    expect(store.coerceConfigValue(spec, '{"timeoutMs":300000}')).toEqual({ ok: true, value: { enabled: true, timeoutMs: 300000 } });
    expect(store.coerceConfigValue(spec, '{"enabled":false,"timeoutMs":300000}')).toEqual({ ok: true, value: { enabled: false, timeoutMs: 300000 } });
    expect(store.coerceConfigValue(spec, '{"timeoutMs":5000}').ok).toBe(false);
    expect(store.coerceConfigValue(spec, '{"timeoutMs":3600001}').ok).toBe(false);
    expect(store.coerceConfigValue(spec, '{"timeoutMs":90.5}').ok).toBe(false);
    expect(store.coerceConfigValue(spec, '{"enabled":"yes"}').ok).toBe(false);
    expect(store.coerceConfigValue(spec, '{"unknown":1}').ok).toBe(false);
  });

  it('persists, cold-loads and clears noProgressNotify through the shared field', async () => {
    // bots.json hand-edit path: registry load normalizes the raw entry.
    const { registry, store } = await loaded({ noProgressNotify: { timeoutMs: 300000 } });
    expect(registry.getBot('app_default').config.noProgressNotify).toEqual({ enabled: true, timeoutMs: 300000 });

    // /config set path: mute lands in the registry + on disk in one round-trip.
    const spec = store.findConfigField('noProgressNotify')!;
    const applied = await store.applyConfigField('app_default', spec, { enabled: false, timeoutMs: 300000 });
    expect(applied).toMatchObject({ ok: true, effect: 'immediate' });
    expect(registry.getBot('app_default').config.noProgressNotify).toEqual({ enabled: false, timeoutMs: 300000 });
    expect(readConfig().noProgressNotify).toEqual({ enabled: false, timeoutMs: 300000 });

    // Cold reload keeps the value (hand-edited bots.json with same content).
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((c: any) => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config.noProgressNotify).toEqual({ enabled: false, timeoutMs: 300000 });

    // unset clears back to the built-in default (enabled, 90s).
    const cleared = await store.applyConfigField('app_default', spec, null);
    expect(cleared).toMatchObject({ ok: true });
    expect(registry.getBot('app_default').config.noProgressNotify).toBeUndefined();
    expect(readConfig().noProgressNotify).toBeUndefined();
  });

  it('stores a per-bot executionConcurrency override, cold-loads it and rejects invalid limits', async () => {
    const { store, registry } = await loaded();
    const spec = store.findConfigField('executionConcurrency')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });
    const value = { enabled: true, defaultPerInitiator: 2, totalPerBot: 3,
      perInitiator: { ou_capacity: 1, ou_unlimited: 'unlimited' as const }, maxQueuedSessions: 10 };
    const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(registry.getBot('app_default').config.executionConcurrency).toEqual(value);
    expect(readConfig().executionConcurrency).toEqual(value);
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((config: any) => cold.registry.registerBot(config));
    expect(cold.registry.getBot('app_default').config.executionConcurrency).toEqual(value);
    expect(store.coerceConfigValue(spec, JSON.stringify({ enabled: true, totalPerBot: -1 })).ok).toBe(false);
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig().executionConcurrency).toBeUndefined();
  });

  it('stores a per-bot providerRecovery override, survives a reload, rejects bad values and unsets', async () => {
    const { store, registry } = await loaded();
    const spec = store.findConfigField('providerRecovery')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });
    const value = { enabled: true, maxWaitMinutes: 30 };
    const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(registry.getBot('app_default').config.providerRecovery).toEqual(value);
    expect(readConfig().providerRecovery).toEqual(value);
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((c: any) => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config.providerRecovery).toEqual(value);
    const bad = store.coerceConfigValue(spec, JSON.stringify({ enabled: true, maxWaitMinutes: 0 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/^invalid_provider_recovery: /);
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig().providerRecovery).toBeUndefined();
  });

  it('stores a per-bot idleAutoCompact default, survives a reload, rejects bad values and unsets', async () => {
    const { store, registry } = await loaded();
    const spec = store.findConfigField('idleAutoCompact')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });
    const value = { enabled: true, minutes: 50, notify: 'compacted' };
    const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(registry.getBot('app_default').config.idleAutoCompact).toEqual(value);
    expect(readConfig().idleAutoCompact).toEqual(value);
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((c: any) => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config.idleAutoCompact).toEqual(value);
    for (const badValue of [{ minutes: 60 }, { notify: 'some' }, { enabled: 'yes' }, { minContextTokens: 1 }]) {
      const bad = store.coerceConfigValue(spec, JSON.stringify(badValue));
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.reason).toMatch(/^invalid_idle_auto_compact: /);
    }
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig().idleAutoCompact).toBeUndefined();
  });

  it('stores a per-bot autoCompact cap, survives a reload, rejects bad values and unsets', async () => {
    const { store, registry } = await loaded();
    const spec = store.findConfigField('autoCompact')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });
    const value = { enabled: true, threshold: 60, maxTokens: 120_000 };
    const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(registry.getBot('app_default').config.autoCompact).toEqual(value);
    expect(readConfig().autoCompact).toEqual(value);
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((c: any) => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config.autoCompact).toEqual(value);
    // 0/null are explicit disable markers and must survive coercion.
    for (const marker of [0, null]) {
      const marked = store.coerceConfigValue(spec, JSON.stringify({ maxTokens: marker }));
      expect(marked).toEqual({ ok: true, value: { maxTokens: marker } });
    }
    for (const badValue of [{ threshold: 0 }, { threshold: 101 }, { maxTokens: -1 }, { maxTokens: 1.5 }, { enabled: 'yes' }, { unknown: 1 }]) {
      const bad = store.coerceConfigValue(spec, JSON.stringify(badValue));
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.reason).toMatch(/^invalid_auto_compact: /);
    }
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig().autoCompact).toBeUndefined();
  });

  it('keeps CLI progress notices and prompt-cache configuration independent across reload and unset', async () => {
    const { store } = await loaded();
    const noticeSpec = store.findConfigField('noProgressNotify')!;
    const cacheSpec = store.findConfigField('promptCache')!;
    const notice = { enabled: true, cliEnabled: true, timeoutMs: 300000 };
    const cache = { ttl: '1h', keepalive: { enabled: true, maxPings: 2 } };
    for (const [spec, value] of [[noticeSpec, notice], [cacheSpec, cache]] as const) {
      const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
      expect(parsed).toEqual({ ok: true, value });
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    }
    expect(readConfig()).toMatchObject({ noProgressNotify: notice, promptCache: cache });
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach((c: any) => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config).toMatchObject({ noProgressNotify: notice, promptCache: cache });
    expect(await cold.store.applyConfigField('app_default', cold.store.findConfigField('promptCache')!, null)).toMatchObject({ ok: true });
    expect(readConfig().promptCache).toBeUndefined();
    expect(readConfig().noProgressNotify).toEqual(notice);
    expect(await cold.store.applyConfigField('app_default', cold.store.findConfigField('promptCache')!, cache)).toMatchObject({ ok: true });
    expect(await cold.store.applyConfigField('app_default', cold.store.findConfigField('noProgressNotify')!, null)).toMatchObject({ ok: true });
    expect(readConfig().noProgressNotify).toBeUndefined();
    expect(readConfig().promptCache).toEqual(cache);
  });

  it('validates, persists, cold-loads and clears opt-in /g defaults', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('groupCreation')!;
    const value = { agents: ['cli_review_app'], tag: 'Work', avatar: 'name' };
    const parsed = store.coerceConfigValue(spec, JSON.stringify(value));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(readConfig().groupCreation).toEqual(value);
    expect(registry.loadBotConfigs()[0].groupCreation).toEqual(value);
    expect(registry.getBot('app_default').config.groupCreation).toEqual(value);
    expect(store.coerceConfigValue(spec, '{"agents":"bad"}').ok).toBe(false);
    await store.applyConfigField('app_default', spec, null);
    expect(readConfig().groupCreation).toBeUndefined();
  });

  it('persists, hot-applies, cold-loads and clears per-bot inviteConfig independently of /g defaults', async () => {
    const groupCreation = { agents: ['cli_group'], tag: 'Work', avatar: 'name' };
    const { registry, store } = await loaded({ groupCreation });
    const spec = store.findConfigField('inviteConfig');
    expect(spec).toBeDefined();
    const value = { agents: ['Review', 'cli_build'] };
    const parsed = store.coerceConfigValue(spec!, JSON.stringify({ agents: [' Review ', 'cli_build', 'Review'] }));
    expect(parsed).toEqual({ ok: true, value });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec!, parsed.value)).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ groupCreation, inviteConfig: value });
    expect(registry.getBot('app_default').config.inviteConfig).toEqual(value);
    const cold = await freshModules();
    cold.registry.loadBotConfigs().forEach(c => cold.registry.registerBot(c));
    expect(cold.registry.getBot('app_default').config).toMatchObject({ groupCreation, inviteConfig: value });
    expect(await cold.store.applyConfigField('app_default', cold.store.findConfigField('inviteConfig')!, null)).toMatchObject({ ok: true });
    expect(readConfig().inviteConfig).toBeUndefined();
    expect(cold.registry.getBot('app_default').config.inviteConfig).toBeUndefined();
    expect(cold.registry.loadBotConfigs()[0].inviteConfig).toBeUndefined();
    expect(readConfig().groupCreation).toEqual(groupCreation);
  });

  it.each([
    { value: null }, { value: [] }, { value: 'bad' },
    { value: { agents: 'Review' } }, { value: { agents: [''] } }, { value: { agents: ['  '] } },
    { value: { agents: [1] } }, { value: { agents: [null] } },
    { value: { avatar: 'name' } }, { value: { typo: [] } },
  ])('rejects malformed inviteConfig on edits and cold loads: %j', async ({ value }) => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('inviteConfig');
    expect(spec).toBeDefined();
    expect(store.coerceConfigValue(spec!, JSON.stringify(value)).ok).toBe(false);
    writeConfig({ inviteConfig: value });
    expect(() => registry.loadBotConfigs()).toThrow();
  });

  it('updates only the selected bot\'s invitation defaults', async () => {
    const { registry, store } = await loaded();
    const other = {
      larkAppId: 'app_other', larkAppSecret: 'secret', cliId: 'codex',
      inviteConfig: { agents: ['cli_other'] },
    };
    writeFileSync(configPath, JSON.stringify([readConfig(), other]));
    const value = { agents: ['cli_review'] };
    expect(await store.applyConfigField('app_default', store.findConfigField('inviteConfig')!, value)).toMatchObject({ ok: true });
    const configs = registry.loadBotConfigs();
    expect(configs.find(c => c.larkAppId === 'app_default')?.inviteConfig).toEqual(value);
    expect(configs.find(c => c.larkAppId === 'app_other')?.inviteConfig).toEqual(other.inviteConfig);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[1]).toEqual(other);
  });

  it.each([{}, { agents: [] }])('accepts an empty inviteConfig without adding defaults: %j', async value => {
    const { registry, store } = await loaded({ inviteConfig: value });
    const spec = store.findConfigField('inviteConfig');
    expect(spec).toBeDefined();
    expect(store.coerceConfigValue(spec!, JSON.stringify(value))).toEqual({ ok: true, value });
    expect(registry.getBot('app_default').config.inviteConfig).toEqual(value);
  });

  it('retires envelopeInjection from CONFIG_FIELDS while tolerating legacy bots.json entries on unrelated edits', async () => {
    const { registry, store } = await loaded({ envelopeInjection: 'off' });
    expect(store.findConfigField('envelopeInjection')).toBeUndefined();
    expect(registry.getBot('app_default').config).not.toHaveProperty('envelopeInjection');

    const p2pSpec = store.findConfigField('p2pMode')!;
    expect(await store.applyConfigField('app_default', p2pSpec, 'thread')).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ p2pMode: 'thread', envelopeInjection: 'off' });
    expect(registry.loadBotConfigs()[0].p2pMode).toBe('thread');
    expect(registry.loadBotConfigs()[0]).not.toHaveProperty('envelopeInjection');
  });

  it('persists Oncall button settings without changing feedback or chat overrides', async () => {
    const original = { feedback: { enabled: true, allowReselect: true }, chatFeedbackPolicies: { oc_a: { enabled: false } } };
    const { registry, store } = await loaded(original);
    const spec = store.findConfigField('oncallGroup')!;
    const parsed = store.coerceConfigValue(spec, JSON.stringify({ enabled: true, chatIds: ['oc_a'] }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(await store.applyConfigField('app_default', spec, parsed.value)).toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject(original);
    expect(readConfig().oncallGroup).toEqual({ enabled: true, chatIds: ['oc_a'] });
    expect(registry.loadBotConfigs()[0].oncallGroup).toEqual({ enabled: true, chatIds: ['oc_a'] });
    expect(registry.getBot('app_default').config.oncallGroup).toEqual({ enabled: true, chatIds: ['oc_a'] });
    expect(store.coerceConfigValue(spec, '{"enabled":"yes"}').ok).toBe(false);
    await store.applyConfigField('app_default', spec, null);
    expect(readConfig().oncallGroup).toBeUndefined();
    expect(readConfig()).toMatchObject(original);
  });

  it('persists bot and per-chat feedback layers and updates the live registry', async () => {
    const { registry, store } = await loaded();
    expect(await store.setBotFeedbackPolicy('app_default', { enabled: true, allowReselect: true })).toMatchObject({ ok: true });
    expect(readConfig().feedback).toMatchObject({ enabled: true, allowReselect: true });
    expect(registry.getBot('app_default').config.feedback).toMatchObject({ enabled: true, allowReselect: true });

    expect(await store.setChatFeedbackPolicy('app_default', 'oc_chat', { enabled: false })).toMatchObject({ ok: true });
    expect(readConfig().chatFeedbackPolicies.oc_chat).toEqual({ enabled: false });
    expect(registry.getBot('app_default').config.chatFeedbackPolicies?.oc_chat).toEqual({ enabled: false });

    expect(await store.setChatFeedbackPolicy('app_default', 'oc_chat', null)).toMatchObject({ ok: true });
    expect(readConfig().chatFeedbackPolicies).toBeUndefined();
    expect(registry.getBot('app_default').config.chatFeedbackPolicies).toBeUndefined();
  });

  it('rejects invalid feedback layers without changing disk or live memory', async () => {
    const { registry, store } = await loaded({ feedback: { enabled: true } });
    const beforeDisk = readConfig();
    const beforeMemory = structuredClone(registry.getBot('app_default').config);
    expect(await store.setChatFeedbackPolicy('app_default', 'oc_chat', { buttons: {} } as any)).toMatchObject({ ok: false, reason: 'invalid_policy' });
    expect(readConfig()).toEqual(beforeDisk);
    expect(registry.getBot('app_default').config).toEqual(beforeMemory);
  });

  it('parseBooleanValue accepts on/off variants and rejects junk', async () => {
    const { store } = await freshModules();
    for (const v of ['on', 'true', '1', 'yes', '开']) expect(store.parseBooleanValue(v)).toBe(true);
    for (const v of ['off', 'false', '0', 'no', '关']) expect(store.parseBooleanValue(v)).toBe(false);
    expect(store.parseBooleanValue('maybe')).toBeUndefined();
  });

  it('findConfigField is case-insensitive; unknown → undefined', async () => {
    const { store } = await freshModules();
    expect(store.findConfigField('MODEL')?.configKey).toBe('model');
    expect(store.findConfigField('disablestreamingcard')?.configKey).toBe('disableStreamingCard');
    expect(store.findConfigField('hiddenstreamingcardbuttons')?.configKey).toBe('hiddenStreamingCardButtons');
    expect(store.findConfigField('PINSTREAMINGCARD')?.configKey).toBe('pinStreamingCard');
    expect(store.findConfigField('nope')).toBeUndefined();
  });

  it('set + unset a string field (model) round-trips to disk and in-memory', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('model')!;

    const r1 = await store.applyConfigField('app_default', spec, 'opus');
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('∅'); expect(r1.newText).toBe('opus'); expect(r1.effect).toBe('next-session'); }
    expect(readConfig().model).toBe('opus');
    expect(registry.getBot('app_default').config.model).toBe('opus');

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().model).toBeUndefined();
    expect(registry.getBot('app_default').config.model).toBeUndefined();
  });

  it('bareRenamePassthrough is off by default, persists only true and applies without restart', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('bareRenamePassthrough')!;
    expect(spec.effect).toBe('immediate');
    expect(registry.getBot('app_default').config.bareRenamePassthrough).toBeUndefined();

    expect((await store.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().bareRenamePassthrough).toBe(true);
    expect(registry.getBot('app_default').config.bareRenamePassthrough).toBe(true);
    const [reloaded] = registry.parseBotConfigsFromText(readFileSync(configPath, 'utf8'));
    expect(reloaded.bareRenamePassthrough).toBe(true);

    expect((await store.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('bareRenamePassthrough');
    expect(registry.getBot('app_default').config.bareRenamePassthrough).toBeUndefined();
    const [invalid] = registry.parseBotConfigsFromText(JSON.stringify([{ ...readConfig(), bareRenamePassthrough: 'true' }]));
    expect(invalid.bareRenamePassthrough).toBeUndefined();
  });

  it('archiveCodex preserves both overrides across reload and unset restores inheritance', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('archiveCodex')!;
    expect(spec.effect).toBe('immediate');
    for (const enabled of [true, false]) {
      expect((await store.applyConfigField('app_default', spec, enabled)).ok).toBe(true);
      expect(readConfig().archiveCodex).toBe(enabled);
      expect(registry.getBot('app_default').config.archiveCodex).toBe(enabled);
      const [reloaded] = registry.parseBotConfigsFromText(readFileSync(configPath, 'utf8'));
      expect(reloaded.archiveCodex).toBe(enabled);
    }
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('archiveCodex');
    expect(registry.getBot('app_default').config.archiveCodex).toBeUndefined();
    const snapshot = store.getConfigSnapshot('app_default');
    expect(snapshot.ok && snapshot.rows.find(field => field.key === 'archiveCodex')?.value).toBe('inherit');
    const [invalid] = registry.parseBotConfigsFromText(JSON.stringify([{ ...readConfig(), archiveCodex: 'false' }]));
    expect(invalid.archiveCodex).toBeUndefined();
  });

  it('botToBotSerialInput tri-state round-trips through /botconfig and unset restores inherit', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('botToBotSerialInput')!;
    expect(spec.key).toBe('botToBotSerialInput');
    expect(spec.effect).toBe('immediate');
    // The field is a tri-state override of a default-ON global: both explicit
    // booleans persist as-is (true pins serial even though the built-in default
    // is on), unlike a default-OFF boolean where false would be dropped.
    for (const enabled of [true, false]) {
      expect((await store.applyConfigField('app_default', spec, enabled)).ok).toBe(true);
      expect(readConfig().botToBotSerialInput).toBe(enabled);
      expect(registry.getBot('app_default').config.botToBotSerialInput).toBe(enabled);
      const [reloaded] = registry.parseBotConfigsFromText(readFileSync(configPath, 'utf8'));
      expect(reloaded.botToBotSerialInput).toBe(enabled);
    }
    // Clearing the field removes the key and the live override; the config card
    // renders the unset state as "inherit" (the global/default layer decides).
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('botToBotSerialInput');
    expect(registry.getBot('app_default').config.botToBotSerialInput).toBeUndefined();
    const snapshot = store.getConfigSnapshot('app_default');
    expect(snapshot.ok && snapshot.rows.find(field => field.key === 'botToBotSerialInput')?.value).toBe('inherit');
    const [invalid] = registry.parseBotConfigsFromText(JSON.stringify([{ ...readConfig(), botToBotSerialInput: 'false' }]));
    expect(invalid.botToBotSerialInput).toBeUndefined();
  });

  it('displayName round-trips, fires the refresher hook, and clears on null', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('displayName')!;
    expect(spec.effect).toBe('immediate');

    let refreshed = 0;
    store.setDisplayNameRefresher(() => { refreshed++; });

    const r1 = await store.applyConfigField('app_default', spec, '小助手');
    expect(r1.ok).toBe(true);
    expect(readConfig().displayName).toBe('小助手');
    expect(registry.getBot('app_default').config.displayName).toBe('小助手');
    expect(refreshed).toBe(1);

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().displayName).toBeUndefined();
    expect(registry.getBot('app_default').config.displayName).toBeUndefined();
    expect(refreshed).toBe(2);

    // A throwing refresher must not fail the apply (best-effort hook).
    store.setDisplayNameRefresher(() => { throw new Error('boom'); });
    const r3 = await store.applyConfigField('app_default', spec, 'X');
    expect(r3.ok).toBe(true);
    expect(readConfig().displayName).toBe('X');
    store.setDisplayNameRefresher(null);
  });

  it('coerceConfigValue enforces the displayName length cap (spec.maxLen) for every entry point', async () => {
    const { store } = await freshModules();
    const spec = store.findConfigField('displayName')!;
    expect(store.coerceConfigValue(spec, 'x'.repeat(64))).toEqual({ ok: true, value: 'x'.repeat(64) });
    expect(store.coerceConfigValue(spec, 'x'.repeat(65))).toEqual({ ok: false, reason: 'too_long' });
    // Fields without maxLen stay uncapped (e.g. brandLabel markdown can be long).
    const brand = store.findConfigField('brandLabel')!;
    expect(store.coerceConfigValue(brand, 'y'.repeat(200)).ok).toBe(true);
  });

  it('parses bot skill policy while leaving omitted policy undefined', async () => {
    const { registry } = await freshModules();
    const [plain, skilled, advancedOnly] = registry.parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'plain', larkAppSecret: 's', cliId: 'codex' },
      {
        larkAppId: 'skilled',
        larkAppSecret: 's',
        cliId: 'codex',
        skills: {
          profiles: ['frontend'],
          include: ['skill:deploy-runbook'],
          exclude: ['skill:old-release'],
          projectSkills: 'trusted',
          mode: 'priority',
          delivery: 'auto',
        },
      },
      {
        larkAppId: 'advanced-only',
        larkAppSecret: 's',
        cliId: 'codex',
        skills: {
          delivery: 'prompt',
          projectSkills: 'all',
        },
      },
    ]));

    expect(plain.skills).toBeUndefined();
    expect(skilled.skills).toEqual({ include: ['skill:deploy-runbook'] });
    expect(advancedOnly.skills).toBeUndefined();
  });

  it('parses silentTurnReactions from bots.json only when true', async () => {
    const { registry } = await freshModules();
    const [on, off, invalid] = registry.parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'silent-on', larkAppSecret: 's', cliId: 'codex', silentTurnReactions: true },
      { larkAppId: 'silent-off', larkAppSecret: 's', cliId: 'codex', silentTurnReactions: false },
      { larkAppId: 'silent-invalid', larkAppSecret: 's', cliId: 'codex', silentTurnReactions: 'true' },
    ]));

    expect(on.silentTurnReactions).toBe(true);
    expect(off.silentTurnReactions).toBeUndefined();
    expect(invalid.silentTurnReactions).toBeUndefined();
  });

  it('parses codexAppCleanInput strictly and defaults it off', async () => {
    const { registry } = await freshModules();
    const [on, off, invalid, missing] = registry.parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'clean-on', larkAppSecret: 's', cliId: 'codex-app', codexAppCleanInput: true },
      { larkAppId: 'clean-off', larkAppSecret: 's', cliId: 'codex-app', codexAppCleanInput: false },
      { larkAppId: 'clean-invalid', larkAppSecret: 's', cliId: 'codex-app', codexAppCleanInput: 'true' },
      { larkAppId: 'clean-missing', larkAppSecret: 's', cliId: 'codex-app' },
    ]));
    expect(on.codexAppCleanInput).toBe(true);
    expect(off.codexAppCleanInput).toBeUndefined();
    expect(invalid.codexAppCleanInput).toBeUndefined();
    expect(missing.codexAppCleanInput).toBeUndefined();
  });

  it('parses substituteMode, retaining a disabled config\'s targets', async () => {
    const { registry } = await freshModules();
    const [enabled, disabled, empty, emailOnly] = registry.parseBotConfigsFromText(JSON.stringify([
      {
        larkAppId: 'sub-on',
        larkAppSecret: 's',
        cliId: 'codex',
        substituteMode: {
          enabled: true,
          disclosure: 'none',
          topicGroups: false,
          topicActiveSessionTrigger: false,
          targets: [
            { userId: 'u_target', name: 'Target User' },
            { openId: 'ou_target', email: 'target@example.com' },
            { bogus: true },
          ],
        },
      },
      {
        larkAppId: 'sub-disabled',
        larkAppSecret: 's',
        cliId: 'codex',
        substituteMode: { enabled: false, targets: [{ userId: 'u_target' }] },
      },
      {
        larkAppId: 'sub-empty',
        larkAppSecret: 's',
        cliId: 'codex',
        substituteMode: { enabled: true, targets: [{ name: 'No ids' }] },
      },
      {
        larkAppId: 'sub-email-only',
        larkAppSecret: 's',
        cliId: 'codex',
        // email is preserved on a target but never matched at runtime, so an
        // email-only target set cannot enable the mode (would be silently dead).
        substituteMode: { enabled: true, targets: [{ email: 'ghost@example.com', name: 'Email only' }] },
      },
    ]));

    expect(enabled.substituteMode).toEqual({
      enabled: true,
      disclosure: 'none',
      targets: [
        { userId: 'u_target', name: 'Target User' },
        { openId: 'ou_target', email: 'target@example.com' },
      ],
    });
    // A disabled config keeps its target list so the dashboard toggle can flip
    // back on without re-entering everyone; only the runtime trigger stays off.
    expect(disabled.substituteMode).toEqual({
      enabled: false,
      disclosure: 'prefix',
      targets: [{ userId: 'u_target' }],
    });
    // Enabled-but-unmatchable stays dropped: an ON state with no openId/userId/
    // unionId target could never trigger (name-only and email-only are dead).
    expect(empty.substituteMode).toBeUndefined();
    expect(emailOnly.substituteMode).toBeUndefined();
  });

  it('sets and unsets JSON skills policy through /config store', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('skills')!;
    const coerced = store.coerceConfigValue(spec, '{"include":["skill:deploy-runbook"],"delivery":"prompt"}');
    expect(coerced).toEqual({ ok: true, value: { include: ['skill:deploy-runbook'] } });
    if (!coerced.ok) throw new Error('coerce failed');

    const r1 = await store.applyConfigField('app_default', spec, coerced.value);
    expect(r1.ok).toBe(true);
    expect(readConfig().skills).toEqual({ include: ['skill:deploy-runbook'] });
    expect(registry.getBot('app_default').config.skills).toEqual({ include: ['skill:deploy-runbook'] });

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().skills).toBeUndefined();
    expect(registry.getBot('app_default').config.skills).toBeUndefined();
  });

  it('sets/round-trips legal per-bot env (JSON) and masks values in the apply result', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('env')!;
    expect(spec.kind).toBe('json');
    expect(spec.effect).toBe('next-session');

    // Legal provider/proxy keys only — stringify primitives, persist + mask.
    const coerced = store.coerceConfigValue(
      spec,
      '{"ANTHROPIC_BASE_URL":"https://api.z.ai/api/anthropic","ANTHROPIC_AUTH_TOKEN":"glm-key","TIMEOUT":30}',
    );
    expect(coerced).toEqual({
      ok: true,
      value: {
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'glm-key',
        TIMEOUT: '30',
      },
    });
    if (!coerced.ok) throw new Error('coerce failed');

    const r1 = await store.applyConfigField('app_default', spec, coerced.value);
    expect(r1.ok).toBe(true);
    // Persisted verbatim (sanitized) to bots.json + memory…
    expect(readConfig().env).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'glm-key',
      TIMEOUT: '30',
    });
    expect(registry.getBot('app_default').config.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'glm-key',
      TIMEOUT: '30',
    });
    // …but the human-facing text masks the values (no token leak in /config get).
    if (r1.ok) {
      expect(r1.newText).not.toContain('glm-key');
      expect(r1.newText).not.toContain('api.z.ai');
      expect(r1.newText).toContain('ANTHROPIC_AUTH_TOKEN=••••');
    }

    // non-object JSON rejected
    expect(store.coerceConfigValue(spec, '"a-string"')).toEqual({ ok: false, reason: 'invalid_json' });
    expect(store.coerceConfigValue(spec, '[1,2]')).toEqual({ ok: false, reason: 'invalid_json' });
    // garbage-only object (no reserved keys, nothing valid after sanitize)
    expect(store.coerceConfigValue(spec, '{"1BAD":"z"}')).toEqual({ ok: false, reason: 'invalid_json' });

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().env).toBeUndefined();
    expect(registry.getBot('app_default').config.env).toBeUndefined();
  });

  it('merges dashboard env saves inside the file lock so concurrent merge/remove keep both changes', async () => {
    const { registry, store } = await loaded({ env: { A: '1' } });
    // Both requests start from the same stale snapshot {A}; computing the merge
    // outside the lock would let the remove drop B (or the add resurrect A).
    const [r1, r2] = await Promise.all([
      store.applyPerBotEnvChange('app_default', { incoming: {}, mode: 'merge', remove: ['A'] }),
      store.applyPerBotEnvChange('app_default', { incoming: { B: '2' }, mode: 'merge' }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(readConfig().env).toEqual({ B: '2' });
    expect(registry.getBot('app_default').config.env).toEqual({ B: '2' });

    const r3 = await store.applyPerBotEnvChange('app_default', { incoming: {}, mode: 'replace' });
    expect(r3).toEqual({ ok: true, envKeys: [] });
    expect(readConfig().env).toBeUndefined();
    expect(registry.getBot('app_default').config.env).toBeUndefined();
  });

  it('does not let a stale reasoningEffort post-lock write resurrect after a newer model cleanup', async () => {
    // P2-1 overlap regression: an older reasoningEffort write whose post-lock
    // continuation is delayed until after a newer model switch has cleared the
    // disk effort must not assign the stale level back into live memory. The
    // memory publication is owned by onCommitted in commit order.
    const { registry, store } = await loaded({ cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'low' });
    const appId = 'app_default';
    const effortSpec = store.findConfigField('reasoningEffort')!;
    const modelSpec = store.findConfigField('model')!;

    // `node:fs` 的 promises 对象与 file-lock 使用的 node:fs/promises 是同一实现，
    // 且作为 CJS 互操作对象其属性可被 spy 替换（ESM 命名空间本身不可配置）。
    const realUnlink = fsp.unlink.bind(fsp);
    let releaseOldRelease: () => void = () => {};
    const oldReleaseHeld = new Promise<void>(resolve => { releaseOldRelease = resolve; });
    let gateArmed = false;
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      const target = String(path);
      if (!gateArmed && target.endsWith('.lock')) {
        gateArmed = true;
        await realUnlink(path, ...rest); // perform the real release so the newer write can acquire
        await oldReleaseHeld;            // pause the older request's post-lock continuation
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);

    try {
      const oldWrite = store.applyConfigField(appId, effortSpec, 'medium');
      await vi.waitFor(() => expect(gateArmed).toBe(true));

      const newWrite = await store.applyConfigField(appId, modelSpec, 'gemini-4-neon-high');
      expect(newWrite.ok).toBe(true);
      expect(readConfig().reasoningEffort).toBeUndefined();
      expect(registry.getBot(appId).config.reasoningEffort).toBeUndefined();

      releaseOldRelease();
      await oldWrite;

      expect(readConfig().reasoningEffort).toBeUndefined();
      expect(registry.getBot(appId).config.reasoningEffort).toBeUndefined();
    } finally {
      unlinkSpy.mockRestore();
      releaseOldRelease();
    }
  });

  it('keeps a restorable legacy effort when rewriting the same Antigravity tier model', async () => {
    // R2-P2-3: a same-value model/CLI rewrite is not a real switch; the verified
    // low/medium/high legacy level on a tier id must survive so a later switch to
    // a base model can restore it.
    const { registry, store } = await loaded({ cliId: 'antigravity', model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    const appId = 'app_default';
    const modelSpec = store.findConfigField('model')!;
    const cliSpec = store.findConfigField('cli')!;

    const sameModel = await store.applyConfigField(appId, modelSpec, 'gemini-4-neon-high');
    expect(sameModel.ok).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high' });

    // Re-selecting the same CLI via the cli field must also preserve it.
    const sameCli = await store.applyConfigField(appId, cliSpec, 'antigravity');
    expect(sameCli.ok).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    // Runtime memory stays filtered (tier encodes the level), disk keeps it.
    expect(registry.getBot(appId).config.reasoningEffort).toBeUndefined();
  });

  it('treats a case-only Antigravity model rewrite as the same tier and keeps legacy effort', async () => {
    // R4-P2-2: Antigravity ids match case-insensitively; Gemini-4-Neon-High and
    // gemini-4-neon-high are the same tier, so the restorable effort must survive.
    const { store } = await loaded({ cliId: 'antigravity', model: 'Gemini-4-Neon-High', reasoningEffort: 'high' });
    const modelSpec = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_default', modelSpec, 'gemini-4-neon-high');
    expect(r.ok).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high' });
  });

  it('purges a permanently illegal Antigravity level on an unchanged base-model rewrite', async () => {
    const { store } = await loaded({ cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'ultra' });
    const modelSpec = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_default', modelSpec, 'gemini-4-neon');
    expect(r.ok).toBe(true);
    expect(readConfig().reasoningEffort).toBeUndefined();
  });

  it('does not let a delayed tier-switch model/effort write overwrite a newer base+high commit', async () => {
    // R2-P2-1 reverse interleaving: A switches base+high -> tier (clears effort)
    // and its post-lock continuation is held after the real lock release. B then
    // switches back to base and C writes high. Releasing A must not roll live
    // memory back to tier+undefined even though disk is base+high.
    const { registry, store } = await loaded({ cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' });
    const appId = 'app_default';
    const modelSpec = store.findConfigField('model')!;
    const effortSpec = store.findConfigField('reasoningEffort')!;

    const realUnlink = fsp.unlink.bind(fsp);
    let releaseA: () => void = () => {};
    const aReleaseHeld = new Promise<void>(resolve => { releaseA = resolve; });
    let gateArmed = false;
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      const target = String(path);
      if (!gateArmed && target.endsWith('.lock')) {
        gateArmed = true;
        await realUnlink(path, ...rest);
        await aReleaseHeld;
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);

    try {
      const aTier = store.applyConfigField(appId, modelSpec, 'gemini-4-neon-high');
      await vi.waitFor(() => expect(gateArmed).toBe(true));
      expect(readConfig()).toMatchObject({ model: 'gemini-4-neon-high' });
      expect(readConfig().reasoningEffort).toBeUndefined();

      const bBase = await store.applyConfigField(appId, modelSpec, 'gemini-4-neon');
      expect(bBase.ok).toBe(true);
      const cHigh = await store.applyConfigField(appId, effortSpec, 'high');
      expect(cHigh.ok).toBe(true);

      expect(readConfig()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
      expect(registry.getBot(appId).config).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });

      releaseA();
      await aTier;

      expect(readConfig()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
      expect(registry.getBot(appId).config).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
    } finally {
      unlinkSpy.mockRestore();
      releaseA();
    }
  });

  it('does not let a delayed modelBackendVariant value write overwrite a newer value commit', async () => {
    // R3-P2-1 value->value: A writes max and is held after its real lock release;
    // B writes standard; releasing A must not roll live memory back to max.
    const { registry, store } = await loaded({ cliId: 'traex', modelBackendVariant: 'standard' });
    const appId = 'app_default';
    const variantSpec = store.findConfigField('modelBackendVariant')!;

    const realUnlink = fsp.unlink.bind(fsp);
    let releaseA: () => void = () => {};
    const aReleaseHeld = new Promise<void>(resolve => { releaseA = resolve; });
    let gateArmed = false;
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      const target = String(path);
      if (!gateArmed && target.endsWith('.lock')) {
        gateArmed = true;
        await realUnlink(path, ...rest);
        await aReleaseHeld;
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);

    try {
      const aMax = store.applyConfigField(appId, variantSpec, 'max');
      await vi.waitFor(() => expect(gateArmed).toBe(true));
      const bStandard = await store.applyConfigField(appId, variantSpec, 'standard');
      expect(bStandard.ok).toBe(true);
      expect(readConfig().modelBackendVariant).toBe('standard');
      expect(registry.getBot(appId).config.modelBackendVariant).toBe('standard');

      releaseA();
      await aMax;
      expect(readConfig().modelBackendVariant).toBe('standard');
      expect(registry.getBot(appId).config.modelBackendVariant).toBe('standard');
    } finally {
      unlinkSpy.mockRestore();
      releaseA();
    }
  });

  it('does not let a delayed modelBackendVariant clear overwrite a newer value commit', async () => {
    // R3-P2-1 clear->value: A clears the variant and is held; B writes standard;
    // releasing A must not clear the newer live value.
    const { registry, store } = await loaded({ cliId: 'traex', modelBackendVariant: 'standard' });
    const appId = 'app_default';
    const variantSpec = store.findConfigField('modelBackendVariant')!;

    const realUnlink = fsp.unlink.bind(fsp);
    let releaseA: () => void = () => {};
    const aReleaseHeld = new Promise<void>(resolve => { releaseA = resolve; });
    let gateArmed = false;
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      const target = String(path);
      if (!gateArmed && target.endsWith('.lock')) {
        gateArmed = true;
        await realUnlink(path, ...rest);
        await aReleaseHeld;
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);

    try {
      const aClear = store.applyConfigField(appId, variantSpec, null);
      await vi.waitFor(() => expect(gateArmed).toBe(true));
      expect(readConfig().modelBackendVariant).toBeUndefined();
      const bStandard = await store.applyConfigField(appId, variantSpec, 'standard');
      expect(bStandard.ok).toBe(true);
      expect(registry.getBot(appId).config.modelBackendVariant).toBe('standard');

      releaseA();
      await aClear;
      expect(readConfig().modelBackendVariant).toBe('standard');
      expect(registry.getBot(appId).config.modelBackendVariant).toBe('standard');
    } finally {
      unlinkSpy.mockRestore();
      releaseA();
    }
  });

  it('rejects reserved env keys (BOTMUX_*/GROK_HOME/CODEX_HOME) instead of silent drop', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('env')!;

    // Any reserved key fails the whole write so users see the error (no
    // split-brain from quietly accepting GROK_HOME while daemon paths stay default).
    expect(store.coerceConfigValue(
      spec,
      '{"ANTHROPIC_BASE_URL":"https://api.z.ai/api/anthropic","BOTMUX_SESSION_ID":"hijack"}',
    )).toEqual({ ok: false, reason: 'reserved_env' });

    expect(store.coerceConfigValue(
      spec,
      '{"GROK_HOME":"/tmp/evil-grok","ANTHROPIC_AUTH_TOKEN":"x"}',
    )).toEqual({ ok: false, reason: 'reserved_env' });

    expect(store.coerceConfigValue(
      spec,
      '{"CODEX_HOME":"/tmp/evil-codex"}',
    )).toEqual({ ok: false, reason: 'reserved_env' });

    // Reserved-only object also fails as reserved_env (not invalid_json).
    expect(store.coerceConfigValue(spec, '{"BOTMUX_X":"y"}')).toEqual({ ok: false, reason: 'reserved_env' });
    // Same rule for dotenv input — CLAUDE_CONFIG_DIR from a launcher script is refused.
    expect(store.coerceConfigValue(spec, 'CLAUDE_CONFIG_DIR=/x\nANTHROPIC_MODEL=m')).toEqual({ ok: false, reason: 'reserved_env' });
  });

  it('accepts dotenv / settings-snippet env text and normalizes to the same map as JSON', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('env')!;
    const want = { ok: true, value: { ANTHROPIC_BASE_URL: 'http://gw:8080', ANTHROPIC_MODEL: 'claude-opus-5-5' } };
    expect(store.coerceConfigValue(spec, 'ANTHROPIC_BASE_URL=http://gw:8080\nexport ANTHROPIC_MODEL="claude-opus-5-5"')).toEqual(want);
    expect(store.coerceConfigValue(spec, '{"env":{"ANTHROPIC_BASE_URL":"http://gw:8080","ANTHROPIC_MODEL":"claude-opus-5-5"}}')).toEqual(want);
    expect(store.coerceConfigValue(spec, 'A="unterminated')).toEqual({ ok: false, reason: 'invalid_env' });
  });

  it('boolean field writes true / deletes key on false (keeps bots.json tidy)', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('disableStreamingCard')!;

    await store.applyConfigField('app_default', spec, true);
    expect(readConfig().disableStreamingCard).toBe(true);
    expect(registry.getBot('app_default').config.disableStreamingCard).toBe(true);

    await store.applyConfigField('app_default', spec, false);
    expect(readConfig().disableStreamingCard).toBeUndefined();
    expect(registry.getBot('app_default').config.disableStreamingCard).toBeUndefined();

    const timing = store.findConfigField('showReplyTiming')!;
    await store.applyConfigField('app_default', timing, true);
    expect(registry.getBot('app_default').config.showReplyTiming).toBe(true);
    expect(registry.loadBotConfigs()[0].showReplyTiming).toBe(true);
    await store.applyConfigField('app_default', timing, false);
    expect(readConfig().showReplyTiming).toBeUndefined();
  });

  it('larkToolBinding is a next-session clearable boolean with defaultOn, aliases bindlarkapp / larkappbinding, and cleans bots.json when true', async () => {
    const { registry, store } = await loaded();
    expect(store.findConfigField('larkToolBinding')?.configKey).toBe('larkToolBinding');
    expect(store.findConfigField('bindLarkApp')?.configKey).toBe('larkToolBinding');
    expect(store.findConfigField('larkAppBinding')?.configKey).toBe('larkToolBinding');

    const spec = store.findConfigField('larkToolBinding')!;
    expect(spec.effect).toBe('next-session');
    expect(spec.clearable).toBe(true);
    expect(spec.defaultOn).toBe(true);

    // Initial state: undefined (renders 'on' because defaultOn: true)
    expect(registry.getBot('app_default').config.larkToolBinding).toBeUndefined();
    expect(readConfig().larkToolBinding).toBeUndefined();

    // Disable (false) -> writes false on disk and in memory
    const r1 = await store.applyConfigField('app_default', spec, false);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('on'); expect(r1.newText).toBe('off'); }
    expect(readConfig().larkToolBinding).toBe(false);
    expect(registry.getBot('app_default').config.larkToolBinding).toBe(false);

    // Enable (true) -> deletes key (back to default), in-memory undefined (= on)
    const r2 = await store.applyConfigField('app_default', spec, true);
    expect(r2.ok).toBe(true);
    if (r2.ok) { expect(r2.oldText).toBe('off'); expect(r2.newText).toBe('on'); }
    expect(readConfig().larkToolBinding).toBeUndefined();
    expect(registry.getBot('app_default').config.larkToolBinding).toBeUndefined();

    // Unset (null) from an explicit-false state also restores the default
    await store.applyConfigField('app_default', spec, false);
    expect(readConfig().larkToolBinding).toBe(false);
    const r3 = await store.applyConfigField('app_default', spec, null);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.newText).toBe('on');
    expect(readConfig().larkToolBinding).toBeUndefined();
    expect(registry.getBot('app_default').config.larkToolBinding).toBeUndefined();
  });

  it('sets and unsets hidden streaming-card buttons through /botconfig', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('hiddenStreamingCardButtons')!;
    const parsed = store.coerceConfigValue(spec, 'close terminal close');
    expect(parsed).toEqual({ ok: true, value: ['terminal', 'close'] });
    expect(store.coerceConfigValue(spec, 'terminal unknown')).toEqual({ ok: false, reason: 'empty' });
    if (!parsed.ok) return;

    const set = await store.applyConfigField('app_default', spec, parsed.value);
    expect(set.ok).toBe(true);
    expect(readConfig().hiddenStreamingCardButtons).toEqual(['terminal', 'close']);
    expect(registry.getBot('app_default').config.hiddenStreamingCardButtons)
      .toEqual(['terminal', 'close']);

    const unset = await store.applyConfigField('app_default', spec, null);
    expect(unset.ok).toBe(true);
    expect(readConfig().hiddenStreamingCardButtons).toBeUndefined();
    expect(registry.getBot('app_default').config.hiddenStreamingCardButtons).toBeUndefined();
  });

  it('defaultOn boolean (cotEnabled): inverted persistence — only explicit false is written', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('cotEnabled')!;
    expect(spec.defaultOn).toBe(true);

    // off → explicit false on disk and in memory. oldText 'on' proves the
    // untouched (absent) value renders as on — the default-ON display path.
    const r1 = await store.applyConfigField('app_default', spec, false);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('on'); expect(r1.newText).toBe('off'); }
    expect(readConfig().cotEnabled).toBe(false);
    expect(registry.getBot('app_default').config.cotEnabled).toBe(false);

    // on → key deleted (back to default), in-memory undefined (= on).
    const r2 = await store.applyConfigField('app_default', spec, true);
    expect(r2.ok).toBe(true);
    if (r2.ok) { expect(r2.oldText).toBe('off'); expect(r2.newText).toBe('on'); }
    expect(readConfig().cotEnabled).toBeUndefined();
    expect(registry.getBot('app_default').config.cotEnabled).toBeUndefined();

    // unset (null) from an explicit-false state also restores the default.
    await store.applyConfigField('app_default', spec, false);
    const r3 = await store.applyConfigField('app_default', spec, null);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.newText).toBe('on');
    expect(readConfig().cotEnabled).toBeUndefined();
  });

  it('switches Codex App progress detail without changing existing tool visibility preferences', async () => {
    const { registry, store } = await loaded({ thinkingCardToolResult: false, replyCardShowTools: false });
    const spec = store.findConfigField('codexAppProgress')!;
    expect(store.coerceConfigValue(spec, 'verbose').ok).toBe(false);
    expect(store.coerceConfigValue(spec, 'compact')).toMatchObject({ ok: true, value: 'compact' });
    expect(await store.applyConfigField('app_default', spec, 'detailed')).toMatchObject({ ok: true, oldText: 'compact' });
    expect(readConfig()).toMatchObject({ codexAppProgress: 'detailed', thinkingCardToolResult: false, replyCardShowTools: false });
    expect(registry.getBot('app_default').config.codexAppProgress).toBe('detailed');
    expect(registry.loadBotConfigs()[0].codexAppProgress).toBe('detailed');
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true, newText: 'compact' });
    expect(readConfig().codexAppProgress).toBeUndefined();
    writeConfig({ codexAppProgress: 'invalid' });
    expect(registry.loadBotConfigs()[0].codexAppProgress).toBeUndefined();
  });

  it('replyCardFinalAsNewMessageAfterMs is off unless set, keeps 0 as always, and unset removes the key', async () => {
    const { registry, store } = await loaded({ replyCardFinalAsNewMessageAfterMs: true });
    const spec = store.findConfigField('replyCardFinalAsNewMessageAfterMs')!;
    const live = () => registry.getBot('app_default').config.replyCardFinalAsNewMessageAfterMs;
    expect(live()).toBeUndefined();
    for (const value of [0, 300_000]) {
      expect((await store.applyConfigField('app_default', spec, value)).ok).toBe(true);
      expect(readConfig().replyCardFinalAsNewMessageAfterMs).toBe(value);
      expect(live()).toBe(value);
      expect(registry.loadBotConfigs()[0].replyCardFinalAsNewMessageAfterMs).toBe(value);
    }
    expect((await store.applyConfigField('app_default', spec, null)).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('replyCardFinalAsNewMessageAfterMs');
    expect(live()).toBeUndefined();
  });

  it('defaultOn boolean (replyCardShowTools): inverted persistence — only explicit false is written', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('replyCardShowTools')!;
    expect(spec.defaultOn).toBe(true);

    const r1 = await store.applyConfigField('app_default', spec, false);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('on'); expect(r1.newText).toBe('off'); }
    expect(readConfig().replyCardShowTools).toBe(false);
    expect(registry.getBot('app_default').config.replyCardShowTools).toBe(false);

    const r2 = await store.applyConfigField('app_default', spec, true);
    expect(r2.ok).toBe(true);
    if (r2.ok) { expect(r2.oldText).toBe('off'); expect(r2.newText).toBe('on'); }
    expect(readConfig().replyCardShowTools).toBeUndefined();
    expect(registry.getBot('app_default').config.replyCardShowTools).toBeUndefined();

    await store.applyConfigField('app_default', spec, false);
    const r3 = await store.applyConfigField('app_default', spec, null);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.newText).toBe('on');
    expect(readConfig().replyCardShowTools).toBeUndefined();
  });

  it('defaultOn boolean (streamingCardFoldedLayout): inverted persistence — only explicit false is written', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('streamingCardFoldedLayout')!;

    const r1 = await store.applyConfigField('app_default', spec, false);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('on'); expect(r1.newText).toBe('off'); }
    expect(readConfig().streamingCardFoldedLayout).toBe(false);
    expect(registry.getBot('app_default').config.streamingCardFoldedLayout).toBe(false);

    const r2 = await store.applyConfigField('app_default', spec, true);
    expect(r2.ok).toBe(true);
    if (r2.ok) { expect(r2.oldText).toBe('off'); expect(r2.newText).toBe('on'); }
    expect(readConfig().streamingCardFoldedLayout).toBeUndefined();
    expect(registry.getBot('app_default').config.streamingCardFoldedLayout).toBeUndefined();

    await store.applyConfigField('app_default', spec, false);
    const r3 = await store.applyConfigField('app_default', spec, null);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.newText).toBe('on');
    expect(readConfig().streamingCardFoldedLayout).toBeUndefined();
  });

  it('usageDisplay is an immediate three-state enum persisted verbatim, cleared via unset', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('usageDisplay')!;
    expect(spec.effect).toBe('immediate');
    expect(spec.kind).toBe('enum');
    expect(spec.clearable).toBe(true);
    expect(spec.enumValues).toEqual(['streaming', 'footer', 'off']);

    // coerce validates the enum (case-insensitive) and rejects nonsense.
    expect(store.coerceConfigValue(spec, 'footer')).toEqual({ ok: true, value: 'footer' });
    expect(store.coerceConfigValue(spec, 'nonsense')).toEqual({ ok: false, reason: 'invalid_enum' });

    const toFooter = await store.applyConfigField('app_default', spec, 'footer');
    expect(toFooter).toMatchObject({ ok: true, newText: 'footer', effect: 'immediate' });
    expect(readConfig().usageDisplay).toBe('footer');
    expect(registry.getBot('app_default').config.usageDisplay).toBe('footer');

    const toOff = await store.applyConfigField('app_default', spec, 'off');
    expect(toOff).toMatchObject({ ok: true, newText: 'off' });
    expect(readConfig().usageDisplay).toBe('off');

    // Clearing (unset) drops the key → back to the default 'streaming'.
    await store.applyConfigField('app_default', spec, null);
    expect(readConfig().usageDisplay).toBeUndefined();
    expect(registry.getBot('app_default').config.usageDisplay).toBeUndefined();
  });

  it('offers only default and unified reply modes and preserves the retired status-card opt-out on writes', async () => {
    const { registry, store } = await loaded({ replyCardMode: 'final-only' });
    const spec = store.findConfigField('replyCardMode')!;
    expect(spec.enumValues).toEqual(['legacy', 'unified']);
    expect(store.coerceConfigValue(spec, 'final-only')).toEqual({ ok: false, reason: 'invalid_enum' });
    expect(registry.getBot('app_default').config).toMatchObject({ replyCardMode: 'unified', disableStreamingCard: true });
    expect((await store.applyConfigField('app_default', spec, 'unified')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ replyCardMode: 'unified', disableStreamingCard: true });
    const offSwitch = store.findConfigField('disableStreamingCard')!;
    expect((await store.applyConfigField('app_default', offSwitch, false)).ok).toBe(true);
    expect(registry.getBot('app_default').config.disableStreamingCard).toBeUndefined();
    expect(registry.loadBotConfigs()[0].disableStreamingCard).toBeUndefined();
  });

  it('codexAppCleanInput is immediate, default-off, and deletes its key when disabled', async () => {
    const { registry, store } = await loaded({ cliId: 'codex-app' });
    const spec = store.findConfigField('codexAppCleanInput')!;
    expect(spec.effect).toBe('immediate');
    expect(registry.getBot('app_default').config.codexAppCleanInput).toBeUndefined();

    const enabled = await store.applyConfigField('app_default', spec, true);
    expect(enabled).toMatchObject({ ok: true, oldText: 'off', newText: 'on', effect: 'immediate' });
    expect(readConfig().codexAppCleanInput).toBe(true);
    expect(registry.getBot('app_default').config.codexAppCleanInput).toBe(true);

    await store.applyConfigField('app_default', spec, false);
    expect(readConfig().codexAppCleanInput).toBeUndefined();
    expect(registry.getBot('app_default').config.codexAppCleanInput).toBeUndefined();
  });

  it('silentTurnReactions writes true / deletes key on false (keeps bots.json tidy)', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('silentTurnReactions')!;

    await store.applyConfigField('app_default', spec, true);
    expect(readConfig().silentTurnReactions).toBe(true);
    expect(registry.getBot('app_default').config.silentTurnReactions).toBe(true);

    await store.applyConfigField('app_default', spec, false);
    expect(readConfig().silentTurnReactions).toBeUndefined();
    expect(registry.getBot('app_default').config.silentTurnReactions).toBeUndefined();
  });

  it('pinStreamingCard is an immediate default-off boolean', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('PINSTREAMINGCARD')!;
    expect(spec).toMatchObject({
      configKey: 'pinStreamingCard',
      kind: 'boolean',
      effect: 'immediate',
      clearable: false,
    });

    const on = await store.applyConfigField('app_default', spec, true);
    expect(on).toMatchObject({ ok: true, oldText: 'off', newText: 'on' });
    expect(readConfig().pinStreamingCard).toBe(true);
    expect(registry.getBot('app_default').config.pinStreamingCard).toBe(true);

    const off = await store.applyConfigField('app_default', spec, false);
    expect(off).toMatchObject({ ok: true, oldText: 'on', newText: 'off' });
    expect(readConfig().pinStreamingCard).toBeUndefined();
    expect(registry.getBot('app_default').config.pinStreamingCard).toBeUndefined();
  });

  it.each(['claudeEffortApplyNow', 'claudeAdvisorButton'] as const)('%s is an immediate default-off switch; only on is written', async (key) => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField(key)!;

    const on = await store.applyConfigField('app_default', spec, true);
    expect(on).toMatchObject({ ok: true, oldText: 'off', newText: 'on' });
    expect(readConfig()[key]).toBe(true);
    expect(registry.getBot('app_default').config[key]).toBe(true);

    const off = await store.applyConfigField('app_default', spec, false);
    expect(off).toMatchObject({ ok: true, oldText: 'on', newText: 'off' });
    expect(readConfig()[key]).toBeUndefined();
    expect(registry.getBot('app_default').config[key]).toBeUndefined();
  });

  it('claudeAdvisorButtonModel: /botconfig takes one model name and clears back to the default', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('claudeAdvisorButtonModel')!;
    for (const bad of ['fable; /clear', 'fable opus', '/advisor', 'x'.repeat(65)]) {
      expect(store.coerceConfigValue(spec, bad)).toMatchObject({ ok: false, reason: 'invalid_claude_advisor_button_model' });
    }
    const good = store.coerceConfigValue(spec, ' fable ');
    expect(good).toEqual({ ok: true, value: 'fable' });

    const set = await store.applyConfigField('app_default', spec, (good as { value: unknown }).value);
    expect(set.ok).toBe(true);
    expect(readConfig().claudeAdvisorButtonModel).toBe('fable');
    expect(registry.getBot('app_default').config.claudeAdvisorButtonModel).toBe('fable');

    const cleared = await store.applyConfigField('app_default', spec, null);
    expect(cleared.ok).toBe(true);
    expect(readConfig().claudeAdvisorButtonModel).toBeUndefined();
    expect(registry.getBot('app_default').config.claudeAdvisorButtonModel).toBeUndefined();
  });

  it('streamingCardCommandButtons: /botconfig refuses a bad list and writes a good one to disk and the live bot', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('streamingCardCommandButtons')!;
    const advisor = [{ label: '🧠 Advisor', command: '/advisor fable' }];
    expect(store.coerceConfigValue(spec, JSON.stringify([...advisor, { label: 'x', command: 'rm -rf /' }])).ok).toBe(false);
    expect(store.coerceConfigValue(spec, JSON.stringify([{ label: 'x', command: '/clear\u001b[2J' }])).ok).toBe(false);
    expect(store.coerceConfigValue(spec, '[]').ok).toBe(false);
    const good = store.coerceConfigValue(spec, JSON.stringify([{ label: ' 🧠 Advisor ', command: '/advisor fable' }]));
    expect(good).toEqual({ ok: true, value: advisor });

    const set = await store.applyConfigField('app_default', spec, (good as { value: unknown }).value);
    expect(set.ok).toBe(true);
    expect(readConfig().streamingCardCommandButtons).toEqual(advisor);
    expect(registry.getBot('app_default').config.streamingCardCommandButtons).toEqual(advisor);

    const cleared = await store.applyConfigField('app_default', spec, null);
    expect(cleared.ok).toBe(true);
    expect(readConfig().streamingCardCommandButtons).toBeUndefined();
    expect(registry.getBot('app_default').config.streamingCardCommandButtons).toBeUndefined();
  });

  it('notifies pinStreamingCard changes only after disk and live memory are synchronized', async () => {
    const { registry, store, pinStreamingCardChange } = await loaded();
    const spec = store.findConfigField('PINSTREAMINGCARD')!;
    const observed: Array<{ enabled: boolean; disk: unknown; memory: unknown }> = [];
    const dispose = pinStreamingCardChange.registerPinStreamingCardChangeHandler((appId, enabled) => {
      observed.push({
        enabled,
        disk: readConfig().pinStreamingCard,
        memory: registry.getBot(appId).config.pinStreamingCard,
      });
    });

    try {
      const on = await store.applyConfigField('app_default', spec, true);
      expect(on.ok).toBe(true);

      const off = await store.applyConfigField('app_default', spec, false);
      expect(off.ok).toBe(true);
    } finally {
      dispose();
    }

    expect(observed).toEqual([
      { enabled: true, disk: true, memory: true },
      { enabled: false, disk: undefined, memory: undefined },
    ]);
  });

  it('does not notify pinStreamingCard no-op writes when the effective boolean is unchanged', async () => {
    const { registry, store, pinStreamingCardChange } = await loaded();
    const spec = store.findConfigField('PINSTREAMINGCARD')!;
    const observed: Array<{ enabled: boolean; disk: unknown; memory: unknown }> = [];
    const dispose = pinStreamingCardChange.registerPinStreamingCardChangeHandler((appId, enabled) => {
      observed.push({
        enabled,
        disk: readConfig().pinStreamingCard,
        memory: registry.getBot(appId).config.pinStreamingCard,
      });
    });

    try {
      const offNoop = await store.applyConfigField('app_default', spec, false);
      expect(offNoop.ok).toBe(true);

      const on = await store.applyConfigField('app_default', spec, true);
      expect(on.ok).toBe(true);

      const onNoop = await store.applyConfigField('app_default', spec, true);
      expect(onNoop.ok).toBe(true);

      const off = await store.applyConfigField('app_default', spec, false);
      expect(off.ok).toBe(true);

      const offNoopAgain = await store.applyConfigField('app_default', spec, false);
      expect(offNoopAgain.ok).toBe(true);
    } finally {
      dispose();
    }

    expect(observed).toEqual([
      { enabled: true, disk: true, memory: true },
      { enabled: false, disk: undefined, memory: undefined },
    ]);
  });

  it('does not notify pinStreamingCard changes when the write fails', async () => {
    const { store, pinStreamingCardChange } = await loaded();
    const spec = store.findConfigField('PINSTREAMINGCARD')!;
    const seen = vi.fn();
    const dispose = pinStreamingCardChange.registerPinStreamingCardChangeHandler(seen);

    try {
      const result = await store.applyConfigField('app_missing', spec, true);
      expect(result).toMatchObject({ ok: false, reason: 'bot_not_registered' });
    } finally {
      dispose();
    }

    expect(seen).not.toHaveBeenCalled();
  });

  it('number field (maxLiveWorkers) round-trips and clears on null', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('maxLiveWorkers')!;
    expect(spec.kind).toBe('number');
    expect(spec.effect).toBe('immediate');

    const r1 = await store.applyConfigField('app_default', spec, 6);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('∅'); expect(r1.newText).toBe('6'); }
    expect(readConfig().maxLiveWorkers).toBe(6);
    expect(registry.getBot('app_default').config.maxLiveWorkers).toBe(6);

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().maxLiveWorkers).toBeUndefined();
    expect(registry.getBot('app_default').config.maxLiveWorkers).toBeUndefined();
  });

  it('idleSuspendMinutes is an immediate clearable number field that round-trips', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('idleSuspendMinutes')!;
    expect(spec).toMatchObject({ kind: 'number', effect: 'immediate', clearable: true });

    // Coerce layer: positive integers only (0/negative/fraction/garbage rejected).
    expect(store.coerceConfigValue(spec, 30)).toEqual({ ok: true, value: 30 });
    expect(store.coerceConfigValue(spec, '45')).toEqual({ ok: true, value: 45 });
    expect(store.coerceConfigValue(spec, 0)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, -1)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 1.5)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 'abc')).toEqual({ ok: false, reason: 'invalid_number' });

    const set = await store.applyConfigField('app_default', spec, 20);
    expect(set).toMatchObject({ ok: true, effect: 'immediate' });
    expect(readConfig().idleSuspendMinutes).toBe(20);
    expect(registry.getBot('app_default').config.idleSuspendMinutes).toBe(20);

    const clear = await store.applyConfigField('app_default', spec, null);
    expect(clear.ok).toBe(true);
    expect(readConfig().idleSuspendMinutes).toBeUndefined();
    expect(registry.getBot('app_default').config.idleSuspendMinutes).toBeUndefined();
  });

  it('cardActionAckTimeoutMs enforces its range and hot-updates the registered Bot', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('cardActionAckTimeoutMs')!;
    expect(spec).toMatchObject({
      kind: 'number',
      effect: 'immediate',
      clearable: true,
      min: 500,
      max: 2_500,
    });
    expect(store.coerceConfigValue(spec, 500)).toEqual({ ok: true, value: 500 });
    expect(store.coerceConfigValue(spec, '2500')).toEqual({ ok: true, value: 2_500 });
    expect(store.coerceConfigValue(spec, 499)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 2_501)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 1_000.5)).toEqual({ ok: false, reason: 'invalid_number' });

    const set = await store.applyConfigField('app_default', spec, 1_200);
    expect(set).toMatchObject({ ok: true, oldText: '∅', newText: '1200', effect: 'immediate' });
    expect(readConfig().cardActionAckTimeoutMs).toBe(1_200);
    expect(registry.getBot('app_default').config.cardActionAckTimeoutMs).toBe(1_200);

    const unset = await store.applyConfigField('app_default', spec, null);
    expect(unset.ok).toBe(true);
    expect(readConfig().cardActionAckTimeoutMs).toBeUndefined();
    expect(registry.getBot('app_default').config.cardActionAckTimeoutMs).toBeUndefined();
  });

  it('herdrIdlePollMaxMs enforces its range and applies from the next session', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('herdrIdlePollMaxMs')!;
    expect(spec).toMatchObject({
      kind: 'number',
      effect: 'next-session',
      clearable: true,
      min: 500,
      max: 120_000,
    });
    expect(store.coerceConfigValue(spec, 500)).toEqual({ ok: true, value: 500 });
    expect(store.coerceConfigValue(spec, '30000')).toEqual({ ok: true, value: 30_000 });
    expect(store.coerceConfigValue(spec, 499)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 120_001)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 1_000.5)).toEqual({ ok: false, reason: 'invalid_number' });

    const set = await store.applyConfigField('app_default', spec, 30_000);
    expect(set).toMatchObject({ ok: true, newText: '30000', effect: 'next-session' });
    expect(readConfig().herdrIdlePollMaxMs).toBe(30_000);
    expect(registry.getBot('app_default').config.herdrIdlePollMaxMs).toBe(30_000);

    const unset = await store.applyConfigField('app_default', spec, null);
    expect(unset.ok).toBe(true);
    expect(readConfig().herdrIdlePollMaxMs).toBeUndefined();
    expect(registry.getBot('app_default').config.herdrIdlePollMaxMs).toBeUndefined();
  });

  it('drops an out-of-range herdrIdlePollMaxMs from bots.json with a warning instead of failing to load', async () => {
    const { registry } = await loaded({ herdrIdlePollMaxMs: 50 });
    expect(registry.getBot('app_default').config.herdrIdlePollMaxMs).toBeUndefined();
    const { registry: valid } = await loaded({ herdrIdlePollMaxMs: 60_000 });
    expect(valid.getBot('app_default').config.herdrIdlePollMaxMs).toBe(60_000);
  });

  it('session owner reminder config round-trips and hot-updates the registered Bot', async () => {
    const { registry } = await loaded();
    const reminderStore = await import('../src/services/session-owner-reminder-config-store.js');
    const value = {
      enabled: true,
      intervalMinutes: 30,
      text: '请继续处理。',
      states: ['idle', 'tui_prompt'],
      quietHours: { enabled: true, start: '23:00', end: '08:30' },
    };
    const saved = await reminderStore.updateSessionOwnerReminderConfig('app_default', value);
    expect(saved).toEqual({ ok: true, config: value });
    expect(readConfig().sessionOwnerReminder).toEqual(value);
    expect(registry.getBot('app_default').config.sessionOwnerReminder).toEqual(value);

    expect(await reminderStore.updateSessionOwnerReminderConfig('app_default', {
      ...value,
      text: '<at user_id="ou_other"></at>',
    })).toEqual({ ok: false, reason: 'invalid_session_owner_reminder' });
    expect(readConfig().sessionOwnerReminder).toEqual(value);
  });

  it('coerceConfigValue(number) accepts positive integers and rejects junk/≤0/fractions', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('maxLiveWorkers')!;
    expect(store.coerceConfigValue(spec, 4)).toEqual({ ok: true, value: 4 });
    expect(store.coerceConfigValue(spec, '12')).toEqual({ ok: true, value: 12 });
    expect(store.coerceConfigValue(spec, 0)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, -3)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 1.5)).toEqual({ ok: false, reason: 'invalid_number' });
    expect(store.coerceConfigValue(spec, 'abc')).toEqual({ ok: false, reason: 'invalid_number' });
  });

  it('cli field persists the chosen adapter id', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('cli')!;
    const r = await store.applyConfigField('app_default', spec, 'codex');
    expect(r.ok).toBe(true);
    expect(readConfig().cliId).toBe('codex');
    expect(readConfig().cliLaunchMode).toBeUndefined();
    expect(readConfig().wrapperCli).toBeUndefined();
    expect(registry.getBot('app_default').config.cliId).toBe('codex');
    expect(registry.getBot('app_default').config.cliLaunchMode).toBeUndefined();
    expect(registry.getBot('app_default').config.wrapperCli).toBeUndefined();
  });

  it('cli field sets and clears Forge x TraeX launch mode atomically', async () => {
    const { registry, store } = await loaded({ cliId: 'traex', reasoningEffort: 'medium' });
    const spec = store.findConfigField('cli')!;
    expect(store.coerceConfigValue(spec, 'forge-x-traex')).toMatchObject({
      ok: true,
      value: { cliId: 'traex', cliLaunchMode: 'forge-traex' },
    });

    const setForge = await store.applyConfigField('app_default', spec, 'forge-x-traex');
    expect(setForge.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'traex', cliLaunchMode: 'forge-traex' });
    expect(readConfig().reasoningEffort).toBe('medium');
    expect(registry.getBot('app_default').config.cliLaunchMode).toBe('forge-traex');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('medium');
    const forgeSnapshot = store.getConfigSnapshot('app_default');
    expect(forgeSnapshot.ok && forgeSnapshot.rows.find(r => r.key === 'cli')?.value).toBe('forge-x-traex');

    const setPlain = await store.applyConfigField('app_default', spec, 'traex');
    expect(setPlain.ok).toBe(true);
    expect(readConfig().cliId).toBe('traex');
    expect(readConfig().cliLaunchMode).toBeUndefined();
    expect(readConfig().reasoningEffort).toBe('medium');
    expect(registry.getBot('app_default').config.cliLaunchMode).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('medium');
  });

  it('cli field rejects Forge x TraeX when existing security isolation would make it invalid', async () => {
    const { store } = await loaded({ cliId: 'traex', readIsolation: true });
    const spec = store.findConfigField('cli')!;
    const result = await store.applyConfigField('app_default', spec, 'forge-x-traex');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('cannot be combined with sandbox or readIsolation');
    expect(readConfig()).toMatchObject({ cliId: 'traex', readIsolation: true });
    expect(readConfig().cliLaunchMode).toBeUndefined();
  });

  it('reasoningEffort is a next-session enum field', async () => {
    const { registry, store } = await loaded({ cliId: 'traex', model: 'DeepSeek-V4-Pro' });
    const spec = store.findConfigField('reasoningEffort')!;
    expect(spec.kind).toBe('enum');
    expect(spec.effect).toBe('next-session');
    expect(store.coerceConfigValue(spec, 'MEDIUM')).toEqual({ ok: true, value: 'medium' });
    expect(store.coerceConfigValue(spec, 'extreme')).toEqual({ ok: false, reason: 'invalid_enum' });

    const r1 = await store.applyConfigField('app_default', spec, 'medium');
    expect(r1.ok).toBe(true);
    expect(readConfig().reasoningEffort).toBe('medium');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('medium');

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it('allows TraeX common reasoning effort when model is unset', async () => {
    const { registry, store } = await loaded({ cliId: 'traex' });
    const spec = store.findConfigField('reasoningEffort')!;
    const r = await store.applyConfigField('app_default', spec, 'medium');
    expect(r.ok).toBe(true);
    expect(readConfig().reasoningEffort).toBe('medium');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('medium');
  });

  it('rejects reasoningEffort writes for unsupported CLIs and model pairs', async () => {
    const unsupportedCli = await loaded({ cliId: 'opencode' });
    const spec = unsupportedCli.store.findConfigField('reasoningEffort')!;
    const r1 = await unsupportedCli.store.applyConfigField('app_default', spec, 'medium');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('reasoning_effort_not_supported');
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(unsupportedCli.registry.getBot('app_default').config.reasoningEffort).toBeUndefined();

    const unsupportedPair = await loaded({ cliId: 'traex', model: 'DeepSeek-V4-Pro' });
    const r2 = await unsupportedPair.store.applyConfigField('app_default', spec, 'xhigh');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('reasoning_effort_not_supported_by_model');
    expect(readConfig().reasoningEffort).toBeUndefined();
    expect(unsupportedPair.registry.getBot('app_default').config.reasoningEffort).toBeUndefined();
  });

  it('rejects model writes that would make the stored reasoningEffort invalid', async () => {
    const { registry, store } = await loaded({ cliId: 'traex', model: 'GPT-5.5', reasoningEffort: 'xhigh' });
    const spec = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_default', spec, 'DeepSeek-V4-Pro');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reasoning_effort_not_supported_by_model');
    expect(readConfig().model).toBe('GPT-5.5');
    expect(readConfig().reasoningEffort).toBe('xhigh');
    expect(registry.getBot('app_default').config.model).toBe('GPT-5.5');
    expect(registry.getBot('app_default').config.reasoningEffort).toBe('xhigh');
  });

  it('serviceTier is a codex-only next-session enum field', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    const spec = store.findConfigField('serviceTier')!;
    expect(spec.kind).toBe('enum');
    expect(spec.effect).toBe('next-session');
    expect(store.coerceConfigValue(spec, 'PRIORITY')).toEqual({ ok: true, value: 'priority' });
    expect(store.coerceConfigValue(spec, 'fast')).toEqual({ ok: false, reason: 'invalid_enum' });

    const explicitDefault = await store.applyConfigField('app_default', spec, 'default');
    expect(explicitDefault.ok).toBe(true);
    expect(readConfig().serviceTier).toBe('default');
    expect(registry.getBot('app_default').config.serviceTier).toBe('default');

    const cleared = await store.applyConfigField('app_default', spec, null);
    expect(cleared.ok).toBe(true);
    expect(readConfig().serviceTier).toBeUndefined();
    expect(registry.getBot('app_default').config.serviceTier).toBeUndefined();
  });

  it('validates accelerated serviceTier against the actual model catalog', async () => {
    const { registry, store } = await loaded({ cliId: 'codex', model: 'gpt-6.1-sol' });
    const spec = store.findConfigField('serviceTier')!;
    vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'not_supported_by_model' });
    const rejected = await store.applyConfigField('app_default', spec, 'ultrafast');
    expect(rejected).toEqual({ ok: false, reason: 'service_tier_not_supported_by_model' });
    expect(validateCodexServiceTier).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-6.1-sol',
      serviceTier: 'ultrafast',
    }));
    expect(readConfig().serviceTier).toBeUndefined();
    expect(registry.getBot('app_default').config.serviceTier).toBeUndefined();

    const saved = await store.applyConfigField('app_default', spec, 'priority');
    expect(saved.ok).toBe(true);
    expect(readConfig().serviceTier).toBe('priority');
  });

  it('rejects accelerated serviceTier without a model and rechecks when model changes', async () => {
    const { store } = await loaded({ cliId: 'codex', model: 'gpt-6.1-sol', serviceTier: 'priority' });
    const tierSpec = store.findConfigField('serviceTier')!;
    vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'model_required' });
    const rejected = await store.applyConfigField('app_default', tierSpec, 'priority');
    expect(rejected).toEqual({ ok: false, reason: 'service_tier_model_required' });

    const modelSpec = store.findConfigField('model')!;
    vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'catalog_unavailable' });
    const changedModel = await store.applyConfigField('app_default', modelSpec, 'gpt-6-astra');
    expect(changedModel).toEqual({ ok: false, reason: 'service_tier_catalog_unavailable' });
  });

  it('rejects serviceTier writes for unsupported CLIs and clears it when switching CLI', async () => {
    const unsupported = await loaded({ cliId: 'opencode' });
    const spec = unsupported.store.findConfigField('serviceTier')!;
    const rejected = await unsupported.store.applyConfigField('app_default', spec, 'priority');
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.reason).toBe('service_tier_not_supported');
    expect(readConfig().serviceTier).toBeUndefined();

    const switched = await loaded({ cliId: 'codex', serviceTier: 'ultrafast' });
    const cliSpec = switched.store.findConfigField('cli')!;
    const switchedCli = await switched.store.applyConfigField('app_default', cliSpec, 'claude-code');
    expect(switchedCli.ok).toBe(true);
    expect(readConfig().serviceTier).toBeUndefined();
    expect(switched.registry.getBot('app_default').config.serviceTier).toBeUndefined();
  });

  it('replyDelivery: claude-code defaults to send; both values persist; unset clears back to that default', async () => {
    const { registry, store } = await loaded({ cliId: 'claude-code' });
    const spec = store.findConfigField('replyDelivery')!;
    expect(spec.kind).toBe('enum');
    expect(spec.effect).toBe('next-session');
    expect(spec.clearable).toBe(true);
    expect(store.coerceConfigValue(spec, 'TRANSCRIPT')).toEqual({ ok: true, value: 'transcript' });
    expect(store.coerceConfigValue(spec, 'send')).toEqual({ ok: true, value: 'send' });
    expect(store.coerceConfigValue(spec, 'auto')).toEqual({ ok: false, reason: 'invalid_enum' });

    // 缺省展示是 send（而非 ∅），claude-code 也不例外——自动转发最终回复按需显式开启。
    const before = store.getConfigSnapshot('app_default');
    expect(before.ok && before.rows.find(r => r.key === 'replyDelivery')?.value).toBe('send');
    expect('replyDelivery' in readConfig()).toBe(false);
    expect(registry.resolveReplyDelivery('app_default')).toBeUndefined();

    // set transcript：opt-in，显式落盘。
    const r1 = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1).toMatchObject({ oldText: 'send', newText: 'transcript', effect: 'next-session' });
    expect(readConfig().replyDelivery).toBe('transcript');
    expect(registry.getBot('app_default').config.replyDelivery).toBe('transcript');
    expect(registry.resolveReplyDelivery('app_default')).toBe('transcript');

    // set send：显式退回也落盘（与缺省同值，但意图是「钉住」，不靠缺省兜）。
    const r2 = await store.applyConfigField('app_default', spec, 'send');
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2).toMatchObject({ oldText: 'transcript', newText: 'send' });
    expect(readConfig().replyDelivery).toBe('send');
    expect(registry.getBot('app_default').config.replyDelivery).toBe('send');
    expect(registry.resolveReplyDelivery('app_default')).toBe('send');

    // unset：删 key，回缺省 send，内存同步为 undefined。
    const r3 = await store.applyConfigField('app_default', spec, null);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3).toMatchObject({ oldText: 'send', newText: 'send' });
    expect('replyDelivery' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.replyDelivery).toBeUndefined();
    expect(registry.resolveReplyDelivery('app_default')).toBeUndefined();
  });

  it('replyDelivery: an explicit "send" in bots.json survives loadBotConfigs (claude-code opts back out)', async () => {
    const { registry, store } = await loaded({ cliId: 'claude-code', replyDelivery: 'send' });
    expect(registry.getBot('app_default').config.replyDelivery).toBe('send');
    expect(registry.resolveReplyDelivery('app_default')).toBe('send');
    const snap = store.getConfigSnapshot('app_default');
    expect(snap.ok && snap.rows.find(r => r.key === 'replyDelivery')?.value).toBe('send');
  });

  it('replyDelivery: non-claude CLIs (codex) default to send; transcript persists on opt-in and unset clears back', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    const spec = store.findConfigField('replyDelivery')!;
    const before = store.getConfigSnapshot('app_default');
    expect(before.ok && before.rows.find(r => r.key === 'replyDelivery')?.value).toBe('send');
    expect(registry.resolveReplyDelivery('app_default')).toBeUndefined();

    const r1 = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1).toMatchObject({ oldText: 'send', newText: 'transcript' });
    expect(readConfig().replyDelivery).toBe('transcript');
    expect(registry.getBot('app_default').config.replyDelivery).toBe('transcript');
    expect(registry.resolveReplyDelivery('app_default')).toBe('transcript');

    const r2 = await store.applyConfigField('app_default', spec, null);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2).toMatchObject({ oldText: 'transcript', newText: 'send' });
    expect('replyDelivery' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.replyDelivery).toBeUndefined();
  });

  it('rejects replyDelivery=transcript for CLIs without transcript capture', async () => {
    // antigravity has only zero-prompt transcript harvest and is still
    // unsupported for ordinary transcript delivery; cursor used to be the
    // exemplar here but gained the capability in #932.
    const { registry, store } = await loaded({ cliId: 'antigravity' });
    const spec = store.findConfigField('replyDelivery')!;
    const before = store.getConfigSnapshot('app_default');
    expect(before.ok && before.rows.find(r => r.key === 'replyDelivery')?.value).toBe('send');
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reply_delivery_unsupported');
    expect('replyDelivery' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.replyDelivery).toBeUndefined();

    // send 在不支持的 CLI 上照样允许，且同样显式落盘。
    const r2 = await store.applyConfigField('app_default', spec, 'send');
    expect(r2.ok).toBe(true);
    expect(readConfig().replyDelivery).toBe('send');
    expect(registry.resolveReplyDelivery('app_default')).toBe('send');
  });

  it('accepts replyDelivery=transcript for cursor (always-on structured fallback since #932)', async () => {
    const { registry, store } = await loaded({ cliId: 'cursor' });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(true);
    expect(readConfig().replyDelivery).toBe('transcript');
    expect(registry.resolveReplyDelivery('app_default')).toBe('transcript');
  });

  it('rejects replyDelivery=transcript for cursor under scratch sandbox (host cannot read merged mirror; never a silent fallback)', async () => {
    const { store } = await loaded({ cliId: 'cursor', sandbox: 'scratch' });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('reply_delivery_unsupported');
    expect(readConfig().replyDelivery).toBeUndefined();
  });

  it('still accepts replyDelivery=transcript for an always-on non-cursor CLI (codex) under scratch — its bridge does not read a merged mirror', async () => {
    const { store } = await loaded({ cliId: 'codex', sandbox: 'scratch' });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(true);
    expect(readConfig().replyDelivery).toBe('transcript');
  });

  it('invariant backstop: switching cliId codex→cursor while scratch+transcript persist is rejected (the replyDelivery-only gate misses this edge)', async () => {
    // 复现 pi 复审洞 1：replyDelivery 写入门禁只在 configKey==='replyDelivery' 时跑，
    // 单查那条边会放行进 cursor 的切换，落盘永久无效组合（dashboard 显「已开启」、
    // 运行时静默回落 send）。rmwBotEntry 的全局不变量必须在 cli 切换这条边拦下。
    const { store } = await loaded({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
    const spec = store.findConfigField('cli')!;
    const r = await store.applyConfigField('app_default', spec, 'cursor');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reply_delivery_unsupported');
    expect(readConfig()).toMatchObject({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
  });

  it('repair path: switching the invalid cursor+scratch+transcript entry to a supporting CLI (codex) succeeds', async () => {
    // 不能把坏 entry 锁死：任何一个字段改到合法组合都必须能写，给运维修复出口。
    const { store } = await loaded({ cliId: 'cursor', sandbox: 'scratch', replyDelivery: 'transcript' });
    const spec = store.findConfigField('cli')!;
    const r = await store.applyConfigField('app_default', spec, 'codex');
    expect(r.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
  });

  it.each(['cursor', 'doubao', 'antigravity'])('invariant backstop: updateBotSandboxMode rejects switching a zero-injection %s bot to scratch (rmwBotEntry path, no promptInjection write)', async cliId => {
    const { registry } = await loaded({ cliId, promptInjection: 'none' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const r = await sandboxStore.updateBotSandboxMode('app_default', 'scratch');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('zero_prompt_unsupported');
    expect(readConfig().sandbox).toBeUndefined();
    expect(registry.getBot('app_default').config.sandbox).not.toBe('scratch');
    // oncall keeps zero injection working
    expect((await sandboxStore.updateBotSandboxMode('app_default', 'oncall')).ok).toBe(true);
    expect(readConfig()).toMatchObject({ promptInjection: 'none', sandbox: 'oncall' });
  });

  it('accepts scratch for a zero-injection Doubao Bot using global ACP', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({
      sessionEnv: { set: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } },
    }));
    try {
      const { registry } = await loaded({ cliId: 'doubao', promptInjection: 'none' });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      expect(await sandboxStore.updateBotSandboxMode('app_default', 'scratch')).toMatchObject({ ok: true, sandbox: 'scratch' });
      expect(readConfig().sandbox).toBe('scratch');
      expect(registry.getBot('app_default').config.sandbox).toBe('scratch');
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('repair exit: a stored zero-injection cursor+scratch entry can leave scratch', async () => {
    await loaded({ cliId: 'cursor', promptInjection: 'none', sandbox: 'scratch' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    expect((await sandboxStore.updateBotSandboxMode('app_default', 'off')).ok).toBe(true);
    expect(readConfig().sandbox).toBeUndefined();
    expect(readConfig().promptInjection).toBe('none');
  });

  it('repair exit: a stored zero-injection cursor+scratch entry can turn zero injection off', async () => {
    const { store } = await loaded({ cliId: 'cursor', promptInjection: 'none', sandbox: 'scratch' });
    const r = await store.applyConfigField('app_default', store.findConfigField('promptInjection')!, 'default');
    expect(r.ok).toBe(true);
    expect(readConfig().promptInjection).not.toBe('none');
    expect(readConfig().sandbox).toBe('scratch');
  });

  it('allows legacy Bot read-only and retired personal access to coexist under the readonly projection', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute: {
      enabled: true, tieredAccessEnabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
    } }));
    try {
      const { registry } = await loaded({ larkAppId: 'cli_target', model: 'fixture' });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      expect(await sandboxStore.updateBotSandboxMode('cli_target', 'readonly')).toMatchObject({ ok: true, sandbox: 'readonly' });
      expect(readConfig().sandbox).toBe('readonly');
      expect(registry.getBot('cli_target').config.sandbox).toBe('readonly');
      expect(sandboxStore.getBotGuestToolPolicy('cli_target')).toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('projects legacy default-on DMs as readonly even when their old tool flag was false', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    const personalSubstitute = {
      enabled: true, dmScope: 'all_internal_human', enableDm: true, readOnlyTools: false,
      targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
    };
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute }));
    try {
      const { registry } = await loaded({ larkAppId: 'cli_target', model: 'fixture' });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      expect(await sandboxStore.updateBotSandboxMode('cli_target', 'readonly')).toMatchObject({ ok: true, sandbox: 'readonly' });
      expect(readConfig().sandbox).toBe('readonly');
      expect(registry.getBot('cli_target').config.sandbox).toBe('readonly');
      expect(sandboxStore.getBotGuestToolPolicy('cli_target')).toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('requires consent before removing the legacy sandbox floor while substitute policy remains', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute: {
      enabled: true, tieredAccessEnabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
    } }));
    try {
      await loaded({ larkAppId: 'cli_target', model: 'fixture', sandbox: 'readonly' });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      const before = readFileSync(configPath, 'utf8');
      expect(await sandboxStore.updateBotSandboxMode('cli_target', 'off'))
        .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(await sandboxStore.updateBotSandboxMode('cli_target', 'off', undefined, undefined, true))
        .toMatchObject({ ok: true, sandbox: 'off' });
      expect(readConfig().sandbox).toBeUndefined();
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('requires fresh consent before an old default-on read-only AI Twin becomes unrestricted', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute: {
      enabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    } }));
    try {
      const { registry } = await loaded({ larkAppId: 'cli_target', model: 'fixture' });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      const before = readFileSync(configPath, 'utf8');
      const globalBefore = readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, 'utf8');
      expect(await sandboxStore.updateBotGuestToolPolicy('cli_target', 'off'))
        .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(registry.getBot('cli_target').config.guestToolPolicy).toBeUndefined();

      expect(await sandboxStore.updateBotGuestToolPolicy('cli_target', 'off', undefined, true))
        .toMatchObject({ ok: true, policy: { mode: 'off', source: 'configured' } });
      expect(readConfig().guestToolPolicy).toBe('off');
      expect(registry.getBot('cli_target').config.guestToolPolicy).toBe('off');
      expect(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, 'utf8')).toBe(globalBefore);
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('requires consent for readonly → off and retires only the paired legacy sandbox field', async () => {
    const previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = `${configPath}.global.json`;
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute: {
      enabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    } }));
    try {
      const { registry } = await loaded({
        larkAppId: 'cli_target', model: 'fixture', sandbox: 'readonly', guestToolPolicy: 'readonly',
        readOnlyTools: { webRead: false },
      });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      const before = readFileSync(configPath, 'utf8');
      expect(await sandboxStore.updateBotGuestToolPolicy('cli_target', 'off'))
        .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);

      expect(await sandboxStore.updateBotGuestToolPolicy('cli_target', 'off', undefined, true))
        .toMatchObject({ ok: true, policy: { mode: 'off' }, sandbox: 'off' });
      expect(readConfig()).toMatchObject({ guestToolPolicy: 'off', readOnlyTools: { webRead: false } });
      expect(readConfig().sandbox).toBeUndefined();
      expect(registry.getBot('cli_target').config.guestToolPolicy).toBe('off');
      expect(registry.getBot('cli_target').config.sandbox).toBeUndefined();
      expect(JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, 'utf8')).personalSubstitute.readOnlyTools).toBe(true);
    } finally {
      if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    }
  });

  it('does not silently replace an allowlist/scratch file sandbox when selecting readonly', async () => {
    for (const sandbox of [true, 'scratch'] as const) {
      const { registry } = await loaded({ sandbox });
      const sandboxStore = await import('../src/services/sandbox-store.js');
      const before = readFileSync(configPath, 'utf8');
      expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'readonly'))
        .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(registry.getBot('app_default').config.guestToolPolicy).toBeUndefined();
      expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'readonly', undefined, true))
        .toMatchObject({ ok: true, sandbox: 'readonly' });
      expect(readConfig()).toMatchObject({ sandbox: 'readonly', guestToolPolicy: 'readonly' });
    }
  });

  it('uses the raw write-lock row when a stale registry still contains deleted policy fields', async () => {
    const { registry } = await loaded({ guestToolPolicy: 'off', sandbox: 'scratch' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const diskEntry = readConfig();
    delete diskEntry.guestToolPolicy;
    diskEntry.sandbox = 'readonly';
    writeFileSync(configPath, JSON.stringify([diskEntry], null, 2));
    const before = readFileSync(configPath, 'utf8');

    expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'off'))
      .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'off', undefined, true))
      .toMatchObject({ ok: true, policy: { mode: 'off', source: 'configured' } });
    expect(readConfig()).toMatchObject({ guestToolPolicy: 'off' });
    expect(readConfig().sandbox).toBeUndefined();
    expect(registry.getBot('app_default').config.sandbox).toBeUndefined();
  });

  it('uses the write-lock disk grants instead of stale registry grants', async () => {
    const allOff = { workspaceCode: false, chatHistory: false, larkRead: false,
      ghRead: false, extensionsRead: false, webRead: false } as const;
    const allOn = { workspaceCode: true, chatHistory: true, larkRead: true,
      ghRead: true, extensionsRead: true, webRead: true } as const;
    const { registry } = await loaded({ guestToolPolicy: 'readonly', sandbox: 'readonly', readOnlyTools: allOff });
    registry.getBot('app_default').config.readOnlyTools = { ...allOn };
    const sandboxStore = await import('../src/services/sandbox-store.js');

    expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'readonly'))
      .toMatchObject({ ok: true, readOnlyTools: allOff });
    expect(readConfig().readOnlyTools).toEqual(allOff);
    expect(registry.getBot('app_default').config.readOnlyTools).toEqual(allOff);
  });

  it('requires confirmation when readonly replaces effective readIsolation/oncall mode', async () => {
    const { registry } = await loaded({ readIsolation: true });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const before = readFileSync(configPath, 'utf8');

    expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'readonly'))
      .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_default').config.guestToolPolicy).toBeUndefined();

    expect(await sandboxStore.updateBotGuestToolPolicy('app_default', 'readonly', undefined, true))
      .toMatchObject({ ok: true, sandbox: 'readonly' });
    expect(readConfig()).toMatchObject({ sandbox: 'readonly', guestToolPolicy: 'readonly' });
    expect(readConfig()).not.toHaveProperty('readIsolation');
    expect(botConfigSandboxMode(registry.getBot('app_default').config)).toBe('readonly');
  });

  it('reads a stored retired Bot policy as readonly without recreating that mode', async () => {
    const { registry } = await loaded({ larkAppId: 'cli_target', guestToolPolicy: 'tiered' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    expect(registry.getBot('cli_target').config).toMatchObject({
      guestToolPolicy: 'readonly', legacyUniqueOwnerRequired: true,
    });
    expect(sandboxStore.getBotGuestToolPolicy('cli_target'))
      .toEqual({ mode: 'readonly', source: 'configured' });

    expect(await sandboxStore.updateBotGuestToolPolicy('cli_target', 'readonly', undefined, true))
      .toMatchObject({ ok: true });
    expect(readConfig()).toMatchObject({ guestToolPolicy: 'readonly', legacyUniqueOwnerRequired: true });
    expect(registry.getBot('cli_target').config.legacyUniqueOwnerRequired).toBe(true);
  });

  it('requires consent before the legacy sandbox endpoint removes its read-only floor', async () => {
    await loaded({ sandbox: 'readonly' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const before = readFileSync(configPath, 'utf8');

    expect(await sandboxStore.updateBotSandboxMode('app_default', 'off'))
      .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    expect(await sandboxStore.updateBotSandboxMode(
      'app_default', 'oncall', undefined, undefined, true,
    )).toMatchObject({ ok: true, sandbox: 'oncall' });
    expect(readConfig().sandbox).toBe('oncall');
  });

  it('requires consent when removing an OS readonly sandbox despite explicit off policy', async () => {
    await loaded({ sandbox: 'readonly', guestToolPolicy: 'off' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    expect(await sandboxStore.updateBotSandboxMode('app_default', 'off'))
      .toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
    expect(await sandboxStore.updateBotSandboxMode('app_default', 'off', undefined, undefined, true))
      .toMatchObject({ ok: true, sandbox: 'off' });
  });

  it('invariant backstop: updateBotSandboxMode rejects switching a cursor+transcript bot to scratch (rmwBotEntry path, no replyDelivery write)', async () => {
    const { registry } = await loaded({ cliId: 'cursor', replyDelivery: 'transcript' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const r = await sandboxStore.updateBotSandboxMode('app_default', 'scratch');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reply_delivery_unsupported');
    expect(readConfig().sandbox).toBeUndefined();
    // 内存态可能由配置归一化填默认 false（盘上缺省才是契约）；关键是不能落成 scratch。
    expect(registry.getBot('app_default').config.sandbox).not.toBe('scratch');
  });

  it('rejects replyDelivery=transcript for doubao under scratch sandbox (#2828: .sessions tree lands in the merged overlay the host bridge cannot read)', async () => {
    const { store } = await loaded({ cliId: 'doubao', sandbox: 'scratch' });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('reply_delivery_unsupported');
    expect(readConfig().replyDelivery).toBeUndefined();
  });

  it.each(['opencode', 'opencode2'])('rejects %s transcript under oncall when the bot moves XDG_DATA_HOME outside the host mount', async cliId => {
    const { store } = await loaded({ cliId, sandbox: 'oncall', env: { XDG_DATA_HOME: '/custom/data' } });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r).toMatchObject({ ok: false, reason: 'reply_delivery_unsupported' });
    expect(readConfig().replyDelivery).toBeUndefined();
  });

  it('accepts replyDelivery=transcript for doubao under oncall (authPaths directory bind keeps the host path readable)', async () => {
    const { store } = await loaded({ cliId: 'doubao', sandbox: 'oncall' });
    const spec = store.findConfigField('replyDelivery')!;
    const r = await store.applyConfigField('app_default', spec, 'transcript');
    expect(r.ok).toBe(true);
    expect(readConfig().replyDelivery).toBe('transcript');
  });

  it('#2828 P2: legacy entry with persisted transcript on a non-capture CLI (no scratch) is not locked — editing an unrelated field succeeds', async () => {
    // 可达形状：claude-code+transcript 切 cliId 到无普通转写采集的 antigravity
    //（invariant master 历来放行，运行时回落 send）。窄化前的判据会把该 bot 的
    // 任何字段编辑锁死在 reply_delivery_unsupported；现在改 model/name 等无关字段必须成功。
    const { store } = await loaded({ cliId: 'antigravity', replyDelivery: 'transcript', model: 'old' });
    const r = await store.applyConfigField('app_default', store.findConfigField('model')!, 'new-model');
    expect(r.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'antigravity', replyDelivery: 'transcript', model: 'new-model' });

    // 直接写 transcript 到不支持的 CLI 仍被写入门禁拒绝（master 既有行为，不在本次放宽面）。
    const reject = await store.applyConfigField('app_default', store.findConfigField('replyDelivery')!, 'transcript');
    expect(reject).toMatchObject({ ok: false, reason: 'reply_delivery_unsupported' });

    // 该存量 entry 切 scratch 也不锁：普通 antigravity 的显式 transcript 只是
    // 运行时回落 send。锁它会误伤存量 bots.json。
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const sr = await sandboxStore.updateBotSandboxMode('app_default', 'scratch');
    expect(sr.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'antigravity', sandbox: 'scratch', replyDelivery: 'transcript' });
  });

  it('#2828 P3: codex+scratch+transcript switching cliId to a never-capture CLI stays allowed (master-reachable legacy shape), to doubao/cursor stays rejected', async () => {
    const { store } = await loaded({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
    const cli = store.findConfigField('cli')!;
    const toOpencode = await store.applyConfigField('app_default', cli, 'opencode');
    expect(toOpencode.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'opencode', sandbox: 'scratch', replyDelivery: 'transcript' });
    // 该存量 entry 的无关编辑不再被锁
    const modelEdit = await store.applyConfigField('app_default', store.findConfigField('model')!, 'm');
    expect(modelEdit.ok).toBe(true);

    // 回到 codex 后切 doubao（真静默边）仍被 rmw 拦
    expect((await store.applyConfigField('app_default', cli, 'codex')).ok).toBe(true);
    const blocked = await store.applyConfigField('app_default', cli, 'doubao');
    expect(blocked).toMatchObject({ ok: false, reason: 'reply_delivery_unsupported' });
    expect(readConfig().cliId).toBe('codex');
  });

  it('doubao default (no explicit replyDelivery) may switch to scratch — the default resolves at runtime, the rmw invariant only rejects persisted transcript', async () => {
    await loaded({ cliId: 'doubao' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const r = await sandboxStore.updateBotSandboxMode('app_default', 'scratch');
    expect(r.ok).toBe(true);
    expect(readConfig()).toMatchObject({ cliId: 'doubao', sandbox: 'scratch' });
    expect(readConfig().replyDelivery).toBeUndefined();
  });

  it('invariant backstop: switching cliId codex→doubao while scratch+transcript persist is rejected', async () => {
    const { store } = await loaded({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
    const spec = store.findConfigField('cli')!;
    const r = await store.applyConfigField('app_default', spec, 'doubao');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reply_delivery_unsupported');
    expect(readConfig()).toMatchObject({ cliId: 'codex', sandbox: 'scratch', replyDelivery: 'transcript' });
  });

  it('invariant backstop: updateBotSandboxMode rejects switching a doubao+transcript bot to scratch (rmwBotEntry path, no replyDelivery write)', async () => {
    const { registry } = await loaded({ cliId: 'doubao', replyDelivery: 'transcript' });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const r = await sandboxStore.updateBotSandboxMode('app_default', 'scratch');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('reply_delivery_unsupported');
    expect(registry.getBot('app_default').config.sandbox).not.toBe('scratch');
  });

  it('doubao enables zero injection oncall but rejects it under scratch (#2828 bypass: none forces transcript past the delivery gate)', async () => {
    const oncall = await loaded({ cliId: 'doubao', sandbox: 'oncall' });
    const noneSpec = oncall.store.findConfigField('promptInjection')!;
    expect((await oncall.store.applyConfigField('app_default', noneSpec, 'none')).ok).toBe(true);

    const scratch = await loaded({ cliId: 'doubao', sandbox: 'scratch' });
    const r = await scratch.store.applyConfigField('app_default', scratch.store.findConfigField('promptInjection')!, 'none');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('zero_prompt_unsupported');
    expect(readConfig().promptInjection).toBeUndefined();
  });

  it('updateBotSandboxPaths refuses `/` / HOME / botmux home / `/run` and relative entries as readWrite and leaves bots.json untouched', async () => {
    const { registry } = await loaded({ sandbox: true, sandboxPaths: { readOnly: ['/opt/ref'] } });
    const sandboxStore = await import('../src/services/sandbox-store.js');
    const { homedir } = await import('node:os');
    for (const bad of ['/', '//', '~', `${homedir()}/`, '~/.botmux', '~/..', '..', '../..', './rel', '/run', '//run/']) {
      const r = await sandboxStore.updateBotSandboxPaths('app_default', { readWrite: ['/opt/proj', bad] });
      expect(r.ok, bad).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe('sandbox_paths_forbidden_read_write');
        expect(r.message).toContain(`「${bad}」`);
        expect(r.forbiddenReadWrite?.map(f => f.path)).toEqual([bad]);
      }
    }
    expect(readConfig().sandboxPaths).toEqual({ readOnly: ['/opt/ref'] });
    expect(registry.getBot('app_default').config.sandboxPaths?.readWrite).toEqual([]);
    // Relative entries in the other tiers are refused by the shape check too.
    for (const tiers of [{ readOnly: ['../x'] }, { deny: ['rel/y'] }]) {
      const r = await sandboxStore.updateBotSandboxPaths('app_default', { readWrite: ['/opt/proj'], ...tiers });
      expect(r.ok, JSON.stringify(tiers)).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe('sandbox_paths_relative_entry');
        expect(r.message).toContain('绝对路径');
      }
    }
    expect(readConfig().sandboxPaths).toEqual({ readOnly: ['/opt/ref'] });
    // On Linux `/` is refused as readOnly too: a read-only root cannot start (#2588).
    const onLinux = process.platform === 'linux';
    for (const root of onLinux ? ['/', '//', ' /./ ', '/run', '/run/'] : []) {
      const r = await sandboxStore.updateBotSandboxPaths('app_default', { readWrite: ['/opt/proj'], readOnly: [root] });
      expect(r.ok, root).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe('sandbox_paths_readonly_launcher_mount');
        expect(r.message).toContain('根目录或 /run');
      }
    }
    expect(readConfig().sandboxPaths).toEqual({ readOnly: ['/opt/ref'] });
    // macOS Seatbelt runs a readOnly `/` fine: saved there.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      const mac = await sandboxStore.updateBotSandboxPaths('app_default', { readWrite: ['/opt/proj'], readOnly: ['/'] });
      expect(mac.ok).toBe(true);
      expect(readConfig().sandboxPaths).toEqual({ readWrite: ['/opt/proj'], readOnly: ['/'] });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    // HOME as readOnly, and deeper paths as readWrite, still save.
    const ok = await sandboxStore.updateBotSandboxPaths('app_default', {
      readWrite: ['~/projects/app'], readOnly: ['~', '/usr', '/run/lock'],
    });
    expect(ok.ok).toBe(true);
    expect(readConfig().sandboxPaths).toEqual({ readWrite: ['~/projects/app'], readOnly: ['~', '/usr', '/run/lock'] });
  });

  it('stringList (customPassthroughCommands) coerces, dedupes, drops daemon-shadowing + junk', async () => {
    const { store } = await freshModules();
    const spec = store.findConfigField('customPassthroughCommands')!;
    expect(spec.kind).toBe('stringList');
    // 逗号/空格混排、缺前导 / 自动补、大写归一、去重；/status 遮蔽 daemon 命令被丢、`/b@d` 非法字符被丢。
    expect(store.coerceConfigValue(spec, 'goal, /export /GOAL /status /b@d'))
      .toEqual({ ok: true, value: ['/goal', '/export'] });
    // 全部非法/被过滤 → empty。
    expect(store.coerceConfigValue(spec, '/status /!nope')).toEqual({ ok: false, reason: 'empty' });
  });

  it('stringList field round-trips array to disk + memory; empty/unset clears the key', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('customPassthroughCommands')!;

    const r1 = await store.applyConfigField('app_default', spec, ['/goal', '/export']);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.oldText).toBe('∅'); expect(r1.newText).toBe('/goal, /export'); expect(r1.effect).toBe('immediate'); }
    expect(readConfig().customPassthroughCommands).toEqual(['/goal', '/export']);
    expect(registry.getBot('app_default').config.customPassthroughCommands).toEqual(['/goal', '/export']);

    // 空数组等价清除（bots.json 保持干净）。
    const r2 = await store.applyConfigField('app_default', spec, []);
    expect(r2.ok).toBe(true);
    expect(readConfig().customPassthroughCommands).toBeUndefined();
    expect(registry.getBot('app_default').config.customPassthroughCommands).toBeUndefined();
  });

  it('stringList (disabledPassthroughCommands) coerces, persists immediately, and clears on empty', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('disabledPassthroughCommands')!;
    expect(spec.kind).toBe('stringList');
    expect(spec.effect).toBe('immediate');
    expect(store.coerceConfigValue(spec, 'Usage, /DIFF /usage /status /b@d /foo:bar'))
      .toEqual({ ok: true, value: ['/usage', '/diff', '/foo:bar'] });
    expect(store.coerceConfigValue(spec, '/status /!bad')).toEqual({ ok: false, reason: 'empty' });

    const r1 = await store.applyConfigField('app_default', spec, ['/usage', '/diff']);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.oldText).toBe('∅');
      expect(r1.newText).toBe('/usage, /diff');
      expect(r1.effect).toBe('immediate');
    }
    expect(readConfig().disabledPassthroughCommands).toEqual(['/usage', '/diff']);
    expect(registry.getBot('app_default').config.disabledPassthroughCommands).toEqual(['/usage', '/diff']);

    const r2 = await store.applyConfigField('app_default', spec, []);
    expect(r2.ok).toBe(true);
    expect(readConfig().disabledPassthroughCommands).toBeUndefined();
    expect(registry.getBot('app_default').config.disabledPassthroughCommands).toBeUndefined();
  });

  it('getConfigCardData surfaces customPassthroughCommands as a space-joined string', async () => {
    const { store } = await loaded({ customPassthroughCommands: ['/goal', '/export'] });
    expect(store.getConfigCardData('app_default')?.customPassthroughCommands).toBe('/goal /export');
    const { store: store2 } = await loaded();
    expect(store2.getConfigCardData('app_default')?.customPassthroughCommands).toBeNull();
  });

  it('persists the document delivery opt-in without erasing it when identity mode changes, and unsets to off', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('larkBotDocumentDelivery')!;
    expect(spec).toBeDefined();
    expect(store.getConfigCardData('app_default')?.booleans.find(b => b.key === 'larkBotDocumentDelivery')?.on).toBe(false);
    expect(store.coerceConfigValue(spec, 'not-boolean')).toMatchObject({ ok: false });
    expect(readConfig()).not.toHaveProperty('larkBotDocumentDelivery');
    expect(await store.applyConfigField('app_default', spec, true)).toMatchObject({ ok: true });
    expect(readConfig().larkBotDocumentDelivery).toBe(true);
    expect(registry.getBot('app_default').config.larkBotDocumentDelivery).toBe(true);
    for (const policy of [
      { enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' },
      { enabled: false, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' },
      { enabled: true, capabilities: ['lark-user', 'bytecloud'], bytecloudExecution: 'trigger-user' },
    ]) {
      const authSpec = store.findConfigField('triggerUserAuth')!;
      const parsed = store.coerceConfigValue(authSpec, JSON.stringify(policy));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(await store.applyConfigField('app_default', authSpec, parsed.value)).toMatchObject({ ok: true });
      expect(readConfig().larkBotDocumentDelivery).toBe(true);
      expect(registry.getBot('app_default').config.larkBotDocumentDelivery).toBe(true);
    }
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig()).not.toHaveProperty('larkBotDocumentDelivery');
    expect(registry.getBot('app_default').config.larkBotDocumentDelivery).toBeUndefined();
    expect(store.getConfigCardData('app_default')?.booleans.find(b => b.key === 'larkBotDocumentDelivery')?.on).toBe(false);
  });

  it('stores the sessionKeyProof opt-in, applies it at once, and unsets to off', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('sessionkeyproof')!;
    expect(spec.configKey).toBe('sessionKeyProof');
    expect(store.getConfigCardData('app_default')?.booleans.find(b => b.key === 'sessionKeyProof')?.on).toBe(false);
    expect(await store.applyConfigField('app_default', spec, true)).toMatchObject({ ok: true });
    expect(readConfig().sessionKeyProof).toBe(true);
    expect(registry.getBot('app_default').config.sessionKeyProof).toBe(true);
    expect(await store.applyConfigField('app_default', spec, null)).toMatchObject({ ok: true });
    expect(readConfig()).not.toHaveProperty('sessionKeyProof');
    expect(registry.getBot('app_default').config.sessionKeyProof).toBeUndefined();
  });

  it('larkUserOwnerFallback is default on: only off is stored, it applies at once, and the /botconfig card shows the live state', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('larkUserOwnerFallback')!;
    const cardState = (key: string) => store.getConfigCardData('app_default')?.booleans.find(b => b.key === key)?.on;
    // Unset means on, and the card says so (default-on toggles used to read as off).
    expect(cardState('larkUserOwnerFallback')).toBe(true);
    expect(cardState('trustSameOwnerBots')).toBe(true);
    const off = await store.applyConfigField('app_default', spec, false);
    expect(off).toMatchObject({ ok: true, oldText: 'on', newText: 'off', effect: 'immediate' });
    expect(readConfig().larkUserOwnerFallback).toBe(false);
    expect(registry.getBot('app_default').config.larkUserOwnerFallback).toBe(false);
    expect(cardState('larkUserOwnerFallback')).toBe(false);
    const on = await store.applyConfigField('app_default', spec, true);
    expect(on).toMatchObject({ ok: true, oldText: 'off', newText: 'on' });
    expect(readConfig()).not.toHaveProperty('larkUserOwnerFallback');
    expect(registry.getBot('app_default').config.larkUserOwnerFallback).toBeUndefined();
    expect(cardState('larkUserOwnerFallback')).toBe(true);
    // A saved off survives a reload of bots.json.
    const { registry: reloaded } = await loaded({ larkUserOwnerFallback: false });
    expect(reloaded.getBot('app_default').config.larkUserOwnerFallback).toBe(false);
  });

  it('startupCommands is a next-session stringList that keeps argument spaces (own parser)', async () => {
    const { store } = await freshModules();
    const spec = store.findConfigField('startupCommands')!;
    expect(spec.kind).toBe('stringList');
    expect(spec.effect).toBe('next-session');
    // Comma/newline split (NOT space) — args survive; leading / auto-added; deduped.
    expect(store.coerceConfigValue(spec, 'effort ultracode, /model opus\n/effort ultracode'))
      .toEqual({ ok: true, value: ['/effort ultracode', '/model opus'] });
    expect(store.coerceConfigValue(spec, '   ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('startupCommands round-trips array to disk + memory; empty clears the key', async () => {
    const { registry, store } = await loaded();
    const spec = store.findConfigField('startupCommands')!;

    const r1 = await store.applyConfigField('app_default', spec, ['/effort ultracode', '/model opus']);
    expect(r1.ok).toBe(true);
    if (r1.ok) { expect(r1.newText).toBe('/effort ultracode, /model opus'); expect(r1.effect).toBe('next-session'); }
    expect(readConfig().startupCommands).toEqual(['/effort ultracode', '/model opus']);
    expect(registry.getBot('app_default').config.startupCommands).toEqual(['/effort ultracode', '/model opus']);

    const r2 = await store.applyConfigField('app_default', spec, []);
    expect(r2.ok).toBe(true);
    expect(readConfig().startupCommands).toBeUndefined();
    expect(registry.getBot('app_default').config.startupCommands).toBeUndefined();
  });

  it('getConfigCardData carries the shared-bot sandbox advice only for shared, unsandboxed bots', async () => {
    const { store: solo } = await loaded();
    expect(solo.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    const { store: shared, registry, sessionGroups } = await loaded({ oncallChats: [{ chatId: 'oc_x', workingDir: '/tmp' }] });
    expect(shared.getConfigCardData('app_default')?.sandboxAdvice).toMatchObject({
      reasons: ['oncall'], cliSupport: 'verified', cliId: 'claude-code',
    });
    const { store: sandboxed } = await loaded({ oncallChats: [{ chatId: 'oc_x', workingDir: '/tmp' }], sandbox: 'oncall' });
    expect(sandboxed.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();

    // A p2pMode='group' session group's oncall binding only pins a workingDir:
    // the talk gate treats it as owner-only, so it is not a sharing signal.
    sessionGroups.initSessionGroups('app_default');
    sessionGroups.registerSessionGroup('oc_x', { ownerOpenId: 'ou_owner', lastSessionId: 'sess-1' });
    expect(shared.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    // Sanity: the registry used by getConfigCardData sees the same store.
    expect(sessionGroups.isSessionGroup('oc_x')).toBe(true);
    expect(registry.getBot('app_default').config.oncallChats).toHaveLength(1);

    // allowedChatGroups is talk-open for a whole group, unless the id is itself
    // a session group.
    const { store: groups, sessionGroups: gs2 } = await loaded({ allowedChatGroups: ['oc_g'] });
    expect(groups.getConfigCardData('app_default')?.sandboxAdvice?.reasons).toEqual(['allowedChatGroups']);
    gs2.initSessionGroups('app_default');
    gs2.registerSessionGroup('oc_g', { ownerOpenId: 'ou_owner', lastSessionId: 'sess-2' });
    expect(groups.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();

    // The legacy readIsolation flag and the global env switch also engage the
    // sandbox at spawn — an already-isolated bot must not be advised.
    const { store: readIso } = await loaded({ readIsolation: true, oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    expect(readIso.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    const { store: envIso } = await loaded({ oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    process.env.BOTMUX_SANDBOX = 'oncall';
    try {
      expect(envIso.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }

    // A launcher wrapper is dropped under the sandbox → dedicated caveat.
    const { store: wrapped } = await loaded({ wrapperCli: 'aiden --', oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    expect(wrapped.getConfigCardData('app_default')?.sandboxAdvice?.cliSupport).toBe('wrapper');

    // Counts use RESOLVED identities: a stale email entry (raw count 2, one
    // effective) must not make the bot look multi-user.
    const { store: stale } = await loaded();
    const upd = await stale.setBotAllowedUsers('app_default', ['ou_owner', 'ghost@corp.com'], 'ou_owner');
    expect(upd.ok).toBe(true);
    expect(readConfig().allowedUsers).toHaveLength(2);
    expect(stale.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
  });

  it('config card advice never throws on a typo BOTMUX_SANDBOX (display-only path)', async () => {
    // The worker's resolver fail-closes (throws) on a bad env value at SPAWN;
    // /botconfig is display-only — before the fix the same throw killed the
    // command (outer catch only logs) and card buttons re-rendered to nothing.
    const { store } = await loaded({ oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    process.env.BOTMUX_SANDBOX = 'oncll';
    try {
      let data;
      expect(() => { data = store.getConfigCardData('app_default'); }).not.toThrow();
      // Fallback = config-only mode (sandbox unset → off) → the shared bot still
      // gets the advice, instead of the whole card disappearing.
      expect(data?.sandboxAdvice?.reasons).toEqual(['oncall']);
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('config card advice is silent for remote backends where no local sandbox engages', async () => {
    for (const backendType of ['riff', 'remote-runner']) {
      const { store } = await loaded({
        cliId: backendType,
        backendType,
        oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
        allowedChatGroups: ['oc_g'],
      });
      expect(
        store.getConfigCardData('app_default')?.sandboxAdvice,
        `advice must be absent for ${backendType}`,
      ).toBeUndefined();
    }
    // The remote exemption wraps the WHOLE resolution: a global env switch must
    // not change the verdict for riff either.
    const { store: riffEnv } = await loaded({ cliId: 'riff', backendType: 'riff', oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    process.env.BOTMUX_SANDBOX = 'oncall';
    try {
      expect(riffEnv.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
    // Local backends keep the advice (pty default / explicit tmux).
    const { store: tmux } = await loaded({ backendType: 'tmux', oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    expect(tmux.getConfigCardData('app_default')?.sandboxAdvice?.reasons).toEqual(['oncall']);
    // Opposite direction: a LOCAL cli resolved onto a remote backend reconciles
    // to pty exactly like the worker pairing does, so the advice stays — not
    // silenced by the unreachable remote backend name.
    const { store: localOnRemote } = await loaded({
      cliId: 'claude-code', backendType: 'riff',
      oncallChats: [{ chatId: 'oc_w', workingDir: '/tmp' }],
    });
    expect(localOnRemote.getConfigCardData('app_default')?.sandboxAdvice?.reasons).toEqual(['oncall']);
  });

  it('pairs a remote CLI id with its backend even when backendType is not written', async () => {
    // The natural config: cliId riff/mojo/remote-runner, no backendType line.
    // The open-coded `cfg.backendType ?? default ?? pty` chain classified these
    // as pty and still showed the advice; the worker resolves the paired backend.
    for (const cliId of ['riff', 'remote-runner']) {
      const { store } = await loaded({
        cliId,
        oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
      });
      expect(
        store.getConfigCardData('app_default')?.sandboxAdvice,
        `advice must be absent for cliId=${cliId} without backendType`,
      ).toBeUndefined();
    }
  });

  it('treats a provably-remote mojo session as non-local', async () => {
    const { store: remote } = await loaded({
      cliId: 'mojo', backendType: 'mojo',
      mojo: { cloud: true, localDaemon: false },
      oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
    });
    expect(remote.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    // cloud without the remote proof stays local (mojo spawns a binary locally).
    const { store: localish } = await loaded({
      cliId: 'mojo', backendType: 'mojo',
      oncallChats: [{ chatId: 'oc_z', workingDir: '/tmp' }],
    });
    expect(localish.getConfigCardData('app_default')?.sandboxAdvice?.reasons).toEqual(['oncall']);
  });

  it('reports a local backend that refuses a file sandbox via the worker gate', async () => {
    // herdr / zellij / zmx / orca run locally but backendSandboxCompatibilityError
    // refuses a sandbox: the advice must not say "verified / turn it on".
    for (const backendType of ['herdr', 'zellij', 'zmx']) {
      const { store } = await loaded({
        backendType,
        oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
      });
      expect(
        store.getConfigCardData('app_default')?.sandboxAdvice?.cliSupport,
        `${backendType} must not be presented as sandbox-capable`,
      ).toBe('blocked');
    }
    // pty/tmux are capable → the ordinary matrix verdict.
    const { store: pty } = await loaded({ oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    expect(pty.getConfigCardData('app_default')?.sandboxAdvice?.cliSupport).toBe('verified');
  });

  it('judges hc sandbox advice by the same worker gate that would launch it', async () => {
    const { backendSandboxCompatibilityError } = await import('../src/adapters/backend/session-backend-selector.js');
    const refused = backendSandboxCompatibilityError({
      backendType: 'hc', cliId: 'claude-code', fileSandboxRequested: true, effectiveReadIsolationRequested: false,
    });
    const { store } = await loaded({ backendType: 'hc', oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }] });
    const advice = store.getConfigCardData('app_default')?.sandboxAdvice;
    expect(advice?.reasons).toEqual(['oncall']);
    expect(advice?.cliSupport).toBe(refused ? 'blocked' : 'verified');
  });

  it('a local mojo session (cloud off or unprovable env) is shown as blocked, cloud mojo is silent', async () => {
    const { store: localMojo } = await loaded({
      cliId: 'mojo', backendType: 'mojo',
      oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
    });
    expect(localMojo.getConfigCardData('app_default')?.sandboxAdvice?.cliSupport).toBe('blocked');
    // cloud + an unprovable PATH override voids the remote proof → local → blocked.
    const { store: envMojo } = await loaded({
      cliId: 'mojo', backendType: 'mojo',
      mojo: { cloud: true, localDaemon: false, env: { PATH: '/opt/fake' } },
      oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
    });
    expect(envMojo.getConfigCardData('app_default')?.sandboxAdvice?.cliSupport).toBe('blocked');
    // Fully remote mojo is silent (localSandboxApplies=false short-circuit).
    const { store: remoteMojo } = await loaded({
      cliId: 'mojo', backendType: 'mojo',
      mojo: { cloud: true, localDaemon: false },
      oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
    });
    expect(remoteMojo.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
  });

  it('typod BOTMUX_SANDBOX fallback still honours readIsolation=true', async () => {    const { store } = await loaded({
      readIsolation: true,
      oncallChats: [{ chatId: 'oc_y', workingDir: '/tmp' }],
    });
    process.env.BOTMUX_SANDBOX = 'oncll';
    try {
      // Already isolated via the legacy flag: the fallback must resolve oncall,
      // not re-advise enabling isolation.
      expect(store.getConfigCardData('app_default')?.sandboxAdvice).toBeUndefined();
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('getConfigCardData joins startupCommands with ", " (commands carry space args)', async () => {
    const { store } = await loaded({ startupCommands: ['/effort ultracode', '/model opus'] });
    expect(store.getConfigCardData('app_default')?.startupCommands).toBe('/effort ultracode, /model opus');
    const { store: store2 } = await loaded();
    expect(store2.getConfigCardData('app_default')?.startupCommands).toBeNull();
  });

  it('getConfigSnapshot reports current values + info', async () => {
    const { store } = await loaded({ model: 'sonnet', disableStreamingCard: true, pinStreamingCard: true });
    const snap = store.getConfigSnapshot('app_default');
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.info.cliId).toBe('claude-code');
      expect(snap.info.resolvedAdmins).toBe(1);
      const model = snap.rows.find(r => r.key === 'model');
      expect(model?.value).toBe('sonnet');
      const card = snap.rows.find(r => r.key === 'disableStreamingCard');
      expect(card?.value).toBe('on');
      const pin = snap.rows.find(r => r.key === 'pinStreamingCard');
      expect(pin?.value).toBe('on');
    }
  });

  it('setBotAllowedUsers persists raw entries and syncs resolved open_ids', async () => {
    const { registry, store } = await loaded();
    const r = await store.setBotAllowedUsers('app_default', ['alice@corp.com', 'ou_owner'], 'ou_owner');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.resolved).toEqual(['ou_alice', 'ou_owner']);

    expect(readConfig().allowedUsers).toEqual(['alice@corp.com', 'ou_owner']);
    const bot = registry.getBot('app_default');
    expect(bot.config.allowedUsers).toEqual(['alice@corp.com', 'ou_owner']);
    expect(bot.resolvedAllowedUsers).toEqual(['ou_alice', 'ou_owner']);
  });

  it('setBotAllowedUsers refuses self-lockout (sender not in resolved list)', async () => {
    const { registry, store } = await loaded();
    const r = await store.setBotAllowedUsers('app_default', ['bob@corp.com'], 'ou_owner');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('self_lockout');
    // Disk + memory untouched.
    expect(readConfig().allowedUsers).toEqual(['ou_owner']);
    expect(registry.getBot('app_default').resolvedAllowedUsers).toEqual(['ou_owner']);
  });

  it('setBotAllowedUsers rejects an all-unresolvable list as empty', async () => {
    const { store } = await loaded();
    const r = await store.setBotAllowedUsers('app_default', ['garbage'], 'ou_owner');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('empty_resolved');
  });

  // 确定性解析失败（邮箱不存在 / 对本应用不可见）不拒绝写入：条目可能只是临时
  // 不可见，且 self-lockout 防护已保证发起人仍生效。但结果必须把未生效条目带
  // 回给 /botconfig 提示，而不是让它静默消失。
  it('setBotAllowedUsers keeps writing but reports a definitively-missing email in unresolvedEmailsAndMobiles', async () => {
    const { store } = await loaded();
    const r = await store.setBotAllowedUsers(
      'app_default', ['alice@corp.com', 'ghost@corp.com'], 'ou_alice',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.resolved).toEqual(['ou_alice']);
    expect(r.unresolvedEmailsAndMobiles).toEqual(['ghost@corp.com']);
    // 原始条目照常落盘，日后联系人可见时可随重新解析恢复。
    expect(readConfig().allowedUsers).toEqual(['alice@corp.com', 'ghost@corp.com']);
  });

  it('setBotAllowedUsers reports a definitively-missing mobile alongside a resolved one', async () => {
    const { store } = await loaded();
    // 测试桩里非邮箱、非 ou_/on_ 的条目一律按 definitive miss（手机号同样走
    // 真实 resolver 的 batch 缺口径）。
    const r = await store.setBotAllowedUsers(
      'app_default', ['alice@corp.com', '13900000000'], 'ou_alice',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.unresolvedEmailsAndMobiles).toEqual(['13900000000']);
  });

  it('setBotAllowedUsers dedupes repeated definitively-missing entries in the warning list', async () => {
    const { store } = await loaded();
    // 同一条失效邮箱在命令里写两次：原始条目照常落盘（不去重用户输入），
    // 但给 /botconfig 的未生效提示只列一次，与 union_id 告警口径一致。
    const r = await store.setBotAllowedUsers(
      'app_default', ['alice@corp.com', 'ghost@corp.com', 'ghost@corp.com'], 'ou_alice',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.unresolvedEmailsAndMobiles).toEqual(['ghost@corp.com']);
  });

  it('setBotAllowedUsers omits warning fields when every entry resolves', async () => {    const { store } = await loaded();
    const r = await store.setBotAllowedUsers('app_default', ['alice@corp.com', 'ou_owner'], 'ou_alice');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.unresolvedEmailsAndMobiles).toBeUndefined();
      expect(r.unresolvedUnionIds).toBeUndefined();
    }
  });

  it('setBotAllowedUsers reports on_ misses only in unresolvedUnionIds, not as email/mobile warnings', async () => {
    const { store } = await loaded();
    // 正常 on_ 与邮箱确定性 miss 同时存在：两类告警互不串台（on_ miss 的分支
    // 由 config-allow-owner-identity.test.ts 覆盖）。
    const r = await store.setBotAllowedUsers(
      'app_default', ['on_buddy', 'ghost@corp.com'], 'ou_buddy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.unresolvedUnionIds).toBeUndefined();
    expect(r.unresolvedEmailsAndMobiles).toEqual(['ghost@corp.com']);
  });

  it('setBotBlockedUsers with [] clears disk entry and in-memory resolved list', async () => {
    const { registry, store } = await loaded({ blockedUsers: ['carol@corp.com'] });
    registry.getBot('app_default').resolvedBlockedUsers = ['ou_carol'];

    const r = await store.setBotBlockedUsers('app_default', []);
    expect(r.ok).toBe(true);
    expect(r).toMatchObject({ ok: true, raw: [], resolved: [] });
    expect(readConfig().blockedUsers).toBeUndefined();
    const bot = registry.getBot('app_default');
    expect(bot.config.blockedUsers).toBeUndefined();
    expect(bot.resolvedBlockedUsers).toEqual([]);
  });

  it('setBotBlockedUsers refuses to block a resolved allowedUsers admin', async () => {
    const { registry, store } = await loaded();
    // 模拟 daemon 启动期把 email 形态的管理员解析成 ou_ 后的内存态。
    registry.getBot('app_default').resolvedAllowedUsers = ['ou_owner', 'ou_alice'];

    const r = await store.setBotBlockedUsers('app_default', ['alice@corp.com']);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('cannot_block_admin');
      expect(r.conflicting).toEqual(['ou_alice']);
    }
    // 绝不落盘 / 不动内存。
    expect(readConfig().blockedUsers).toBeUndefined();
    expect(registry.getBot('app_default').resolvedBlockedUsers).toEqual([]);
  });

  it('setBotBlockedUsers refuses to block the current owner', async () => {
    const { store } = await loaded();
    const r = await store.setBotBlockedUsers('app_default', ['ou_owner']);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('cannot_block_admin');
      expect(r.conflicting).toEqual(['ou_owner']);
    }
  });

  it('setBotBlockedUsers rejects an all-unresolvable list as empty', async () => {
    const { store } = await loaded();
    const r = await store.setBotBlockedUsers('app_default', ['garbage']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('empty_resolved');
  });

  it('setBotBlockedUsers returns bot_not_registered for an unknown app', async () => {
    const { store } = await loaded();
    const r = await store.setBotBlockedUsers('app_missing', ['carol@corp.com']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('bot_not_registered');
  });

  it('setBotBlockedUsers persists raw entries, syncs memory, and keeps the shared sidecar union (allowed ∪ blocked)', async () => {
    const { registry, store } = await loaded();
    // 先让 sidecar 里有 allowedUsers 的映射（与运行时 set allowedUsers 同路径）。
    const allow = await store.setBotAllowedUsers('app_default', ['ou_owner'], 'ou_owner');
    expect(allow.ok).toBe(true);

    const r = await store.setBotBlockedUsers('app_default', ['carol@corp.com', 'on_bob']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.resolved).toEqual(['ou_carol', 'ou_bob']);

    expect(readConfig().blockedUsers).toEqual(['carol@corp.com', 'on_bob']);
    const bot = registry.getBot('app_default');
    expect(bot.config.blockedUsers).toEqual(['carol@corp.com', 'on_bob']);
    expect(bot.resolvedBlockedUsers).toEqual(['ou_carol', 'ou_bob']);

    // 同一 sidecar：blocked 写入不得把 allowed 的缓存键 prune 掉（retainKeys 取并集）。
    const sidecar = JSON.parse(readFileSync(join(process.env.SESSION_DATA_DIR!, 'allowed-users-cache-app_default.json'), 'utf-8'));
    expect(sidecar.map).toMatchObject({
      ou_owner: 'ou_owner',
      'carol@corp.com': 'ou_carol',
      on_bob: 'ou_bob',
    });
  });

  it('removeBlockedUsers lifts email/on_ raw entries that resolve to the target open_id', async () => {
    const { registry, store } = await loaded({ blockedUsers: ['carol@corp.com', 'on_bob', 'ou_dave'] });
    registry.getBot('app_default').resolvedBlockedUsers = ['ou_carol', 'ou_bob', 'ou_dave'];

    const r = await store.removeBlockedUsers('app_default', ['ou_carol']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.raw).toEqual(['on_bob', 'ou_dave']);
      expect(r.resolved).toEqual(['ou_bob', 'ou_dave']);
    }
    expect(readConfig().blockedUsers).toEqual(['on_bob', 'ou_dave']);
    const bot = registry.getBot('app_default');
    expect(bot.config.blockedUsers).toEqual(['on_bob', 'ou_dave']);
    expect(bot.resolvedBlockedUsers).toEqual(['ou_bob', 'ou_dave']);
  });

  it('removeBlockedUsers keeps non-matching alias entries and is a no-op when nothing maps', async () => {
    const { registry, store } = await loaded({ blockedUsers: ['carol@corp.com', 'on_bob'] });
    registry.getBot('app_default').resolvedBlockedUsers = ['ou_carol', 'ou_bob'];

    const r = await store.removeBlockedUsers('app_default', ['ou_someone_else']);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.raw).toEqual(['carol@corp.com', 'on_bob']);
    // 无命中：磁盘与内存原样。
    expect(readConfig().blockedUsers).toEqual(['carol@corp.com', 'on_bob']);
    expect(registry.getBot('app_default').resolvedBlockedUsers).toEqual(['ou_carol', 'ou_bob']);
  });

  it('removeBlockedUsers still succeeds when the list carries a definitively unresolvable legacy entry', async () => {
    // 脏态直写：一个不可能解析的垃圾条目与一个正常邮箱条目并存。全量
    // setBotBlockedUsers 重解析会以 empty_resolved 拒绝；定向解除不得被它挡住。
    const { registry, store } = await loaded({ blockedUsers: ['carol@corp.com', 'garbage'] });
    registry.getBot('app_default').resolvedBlockedUsers = ['ou_carol'];

    const r = await store.removeBlockedUsers('app_default', ['ou_carol']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 垃圾条目证据不足 → 保留；邮箱条目映射命中 → 剔除。
      expect(r.raw).toEqual(['garbage']);
      expect(r.resolved).toEqual([]);
    }
    expect(readConfig().blockedUsers).toEqual(['garbage']);
  });

  it('removeBlockedUsers clearing the last entry goes through the clear path', async () => {
    const { registry, store } = await loaded({ blockedUsers: ['carol@corp.com'] });
    registry.getBot('app_default').resolvedBlockedUsers = ['ou_carol'];

    const r = await store.removeBlockedUsers('app_default', ['ou_carol']);
    expect(r).toMatchObject({ ok: true, raw: [], resolved: [] });
    expect(readConfig().blockedUsers).toBeUndefined();
    expect(registry.getBot('app_default').config.blockedUsers).toBeUndefined();
  });

  it('removeBlockedUsers with no targets is an idempotent no-op', async () => {
    const { store } = await loaded({ blockedUsers: ['carol@corp.com'] });
    const r = await store.removeBlockedUsers('app_default', []);
    expect(r).toMatchObject({ ok: true });
    expect(readConfig().blockedUsers).toEqual(['carol@corp.com']);
  });

  it('removeBlockedUsers returns bot_not_registered for an unknown app', async () => {
    const { store } = await loaded();
    const r = await store.removeBlockedUsers('app_missing', ['ou_carol']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('bot_not_registered');
  });

  it('coerceConfigValue parses per kind (bool/enum/cli) and rejects junk', async () => {
    const { store } = await freshModules();
    const boolSpec = store.findConfigField('disableStreamingCard')!;
    expect(store.coerceConfigValue(boolSpec, 'on')).toEqual({ ok: true, value: true });
    expect(store.coerceConfigValue(boolSpec, 'nope')).toEqual({ ok: false, reason: 'invalid_bool' });
    const langSpec = store.findConfigField('lang')!;
    expect(store.coerceConfigValue(langSpec, 'EN')).toEqual({ ok: true, value: 'en' });
    expect(store.coerceConfigValue(langSpec, 'fr')).toEqual({ ok: false, reason: 'invalid_enum' });
    const cliSpec = store.findConfigField('cli')!;
    expect(store.coerceConfigValue(cliSpec, 'codex')).toMatchObject({ ok: true, value: { cliId: 'codex' } });
    expect(store.coerceConfigValue(cliSpec, 'bogus-cli')).toEqual({ ok: false, reason: 'invalid_cli' });
    const authSpec = store.findConfigField('codexAuthSync')!;
    expect(store.coerceConfigValue(authSpec, 'ISOLATED')).toEqual({ ok: true, value: 'isolated' });
    expect(store.coerceConfigValue(authSpec, 'global')).toEqual({ ok: false, reason: 'invalid_enum' });
  });

  it('persists codexAuthSync through the generic /config store path', async () => {
    const { registry, store } = await loaded({ cliId: 'codex' });
    const spec = store.findConfigField('codexAuthSync')!;
    const set = await store.applyConfigField('app_default', spec, 'isolated');
    expect(set.ok).toBe(true);
    expect(readConfig().codexAuthSync).toBe('isolated');
    expect(registry.getBot('app_default').config.codexAuthSync).toBe('isolated');

    const cleared = await store.applyConfigField('app_default', spec, null);
    expect(cleared.ok).toBe(true);
    expect(readConfig().codexAuthSync).toBeUndefined();
    expect(registry.getBot('app_default').config.codexAuthSync).toBeUndefined();
  });

  it('getConfigCardData returns the card view (booleans + cli options + model choices)', async () => {
    const { store } = await loaded({ model: 'opus', disableStreamingCard: true, pinStreamingCard: true });
    const data = store.getConfigCardData('app_default', ['opus', 'sonnet']);
    expect(data).not.toBeNull();
    expect(data!.cliId).toBe('claude-code');
    expect(data!.model).toBe('opus');
    expect(data!.modelChoices).toEqual(['opus', 'sonnet']);
    expect(data!.cliOptions.length).toBeGreaterThan(0);
    expect(data!.cliOptions.map(option => option.id)).toContain('forge-x-traex');
    expect(data!.booleans.find(b => b.key === 'disableStreamingCard')?.on).toBe(true);
    expect(data!.booleans.find(b => b.key === 'pinStreamingCard')?.on).toBe(true);
    const { store: store2 } = await loaded({ model: 'opus' });
    expect(store2.getConfigCardData('app_default', ['opus'])!.booleans.find(b => b.key === 'pinStreamingCard')?.on).toBe(false);
    const { store: store3 } = await loaded({ cliId: 'traex', cliLaunchMode: 'forge-traex' });
    expect(store3.getConfigCardData('app_default')!.cliId).toBe('forge-x-traex');
    expect(store.getConfigCardData('app_missing')).toBeNull();
  });

  it('returns bot_not_registered for an unknown bot', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('model')!;
    const r = await store.applyConfigField('app_missing', spec, 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('bot_not_registered');
  });

  it('persists idleSpinSuspend without dropping other bot fields', async () => {
    const { registry, store } = await loaded({ workingDir: '/tmp/keep-me', maxLiveWorkers: 12 });
    const spec = store.findConfigField('idleSpinSuspend')!;
    const coerced = store.coerceConfigValue(spec, JSON.stringify({ cpuPercent: 30, cliIds: ['traex'] }));
    expect(coerced.ok).toBe(true);
    const r = await store.applyConfigField('app_default', spec, (coerced as any).value);
    expect(r.ok).toBe(true);
    const persisted = readConfig();
    expect(persisted.idleSpinSuspend).toMatchObject({ cpuPercent: 30, cliIds: ['traex'] });
    expect(persisted.workingDir).toBe('/tmp/keep-me');
    expect(persisted.maxLiveWorkers).toBe(12);
    expect(registry.getBot('app_default').config.idleSpinSuspend).toMatchObject({ cpuPercent: 30 });
  });

  it('rejects an out-of-range idleSpinSuspend without writing', async () => {
    const { store } = await loaded({ maxLiveWorkers: 12 });
    const spec = store.findConfigField('idleSpinSuspend')!;
    const coerced = store.coerceConfigValue(spec, JSON.stringify({ cpuPercent: 0 }));
    expect(coerced.ok).toBe(false);
    expect(readConfig().idleSpinSuspend).toBeUndefined();
    expect(readConfig().maxLiveWorkers).toBe(12);
  });
  it('R22: CLI 切回 Claude 时保留的旧 model 也要过当前 replace 名单', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'botmux-r22-cli-switch-'));
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
    }));
    const saved = {
      base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX,
    };
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.BOTMUX_SANDBOX;
    try {
      // 起始 Codex bot 保留旧 opus，Claude profile 指向 replace 仅含 custom-model。
      const { store } = await loaded({ cliId: 'codex', model: 'opus', cliConfigDir: profileDir });
      const rejected = await store.applyConfigField('app_default', store.findConfigField('cli')!, 'claude-code');
      expect(rejected).toMatchObject({ ok: false, reason: 'config_selection_changed' });
      const diskAfterReject = readConfig();
      expect(diskAfterReject.cliId).toBe('codex');
      expect(diskAfterReject.model).toBe('opus');

      // 保留的 model 在名单内时切换成功。
      const { store: store2 } = await loaded({ cliId: 'codex', model: 'custom-model', cliConfigDir: profileDir });
      const ok = await store2.applyConfigField('app_default', store2.findConfigField('cli')!, 'claude-code');
      expect(ok).toMatchObject({ ok: true });
      expect(readConfig().cliId).toBe('claude-code');
      expect(readConfig().model).toBe('custom-model');
    } finally {
      if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
      if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
      if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('R24: wrapped Claude 切回原生时不得用旧 wrapper 跳过 replace 校验', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'botmux-r24-wrap-switch-'));
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'custom-model' }] },
    }));
    const saved = {
      base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, sandbox: process.env.BOTMUX_SANDBOX,
    };
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.BOTMUX_SANDBOX;
    try {
      // 起始为 wrapped Claude（旧 wrapper），保留名单外 gateway-only model。
      const { store } = await loaded({
        cliId: 'claude-code', wrapperCli: 'some-gateway-wrapper', model: 'gateway-only', cliConfigDir: profileDir,
      });
      // 切到原生 claude-code 选择项：旧 wrapper 不得回退，名单外保留 model 应被拒。
      const rejected = await store.applyConfigField('app_default', store.findConfigField('cli')!, 'claude-code');
      expect(rejected).toMatchObject({ ok: false, reason: 'config_selection_changed' });
      const disk = readConfig();
      expect(disk.wrapperCli).toBe('some-gateway-wrapper');
      expect(disk.model).toBe('gateway-only');

      // 保留 model 在名单内时切换成功且 wrapper 被清除。
      const { store: store2 } = await loaded({
        cliId: 'claude-code', wrapperCli: 'some-gateway-wrapper', model: 'custom-model', cliConfigDir: profileDir,
      });
      const ok = await store2.applyConfigField('app_default', store2.findConfigField('cli')!, 'claude-code');
      expect(ok).toMatchObject({ ok: true });
      expect(readConfig().cliId).toBe('claude-code');
      expect(readConfig().wrapperCli).toBeUndefined();
      expect(readConfig().model).toBe('custom-model');
    } finally {
      if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base; else delete process.env.ANTHROPIC_BASE_URL;
      if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token; else delete process.env.ANTHROPIC_AUTH_TOKEN;
      if (saved.sandbox !== undefined) process.env.BOTMUX_SANDBOX = saved.sandbox; else delete process.env.BOTMUX_SANDBOX;
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});

describe('codexProfile cross-field gate across generic write surfaces (#2037)', () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-profile-gate-'));
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
    process.env.SESSION_DATA_DIR = dir;
  });
  afterEach(() => { delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR; });

  async function setupRegistry() {
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach((c: any) => registry.registerBot(c));
    return { registry, store };
  }
  const profileBotJson = () => JSON.stringify([{
    larkAppId: 'app_default', larkAppSecret: 'secret', cliId: 'codex', codexProfile: 'selected',
  }]);

  it.each([
    ['startupCommands', ['/effort low']],
    ['codexAuthSync', 'isolated'],
    ['backendType', 'zellij'],
  ] as const)('rejects %s from a generic /config write when a codexProfile is set', async (key, value) => {
    writeFileSync(process.env.BOTS_CONFIG!, profileBotJson());
    const { registry, store } = await setupRegistry();
    const before = readFileSync(process.env.BOTS_CONFIG!, 'utf8');
    const r = await store.applyConfigField('app_default', store.findConfigField(key)!, value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('Codex profile');
    expect(readFileSync(process.env.BOTS_CONFIG!, 'utf8')).toBe(before);
    const onDisk = JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0];
    expect(onDisk[key]).toBeUndefined();
    expect(registry.getBot('app_default').config.codexProfile).toBe('selected');
  });

  it('rejects a non-default service tier through the generic path while keeping the profile', async () => {
    writeFileSync(process.env.BOTS_CONFIG!, profileBotJson());
    const { store } = await setupRegistry();
    const r = await store.applyConfigField('app_default', store.findConfigField('serviceTier')!, 'priority');
    expect(r.ok).toBe(false);
    expect(JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0])
      .toMatchObject({ cliId: 'codex', codexProfile: 'selected' });
  });

  it('still accepts an unrelated field (model) for a profile bot', async () => {
    writeFileSync(process.env.BOTS_CONFIG!, profileBotJson());
    const { store } = await setupRegistry();
    const r = await store.applyConfigField('app_default', store.findConfigField('model')!, 'gpt-test');
    expect(r.ok).toBe(true);
    expect(JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0])
      .toMatchObject({ codexProfile: 'selected', model: 'gpt-test' });
  });

  it('does not affect bots without a profile: startupCommands still writes', async () => {
    writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([{
      larkAppId: 'app_default', larkAppSecret: 'secret', cliId: 'codex',
    }]));
    const { store } = await setupRegistry();
    const r = await store.applyConfigField('app_default', store.findConfigField('startupCommands')!, ['/effort low']);
    expect(r.ok).toBe(true);
    expect(JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0].startupCommands)
      .toEqual(['/effort low']);
  });

  it('writeRawConfigAtomic refuses a whole generation the loader would reject, leaving the file intact', async () => {
    const { writeRawConfigAtomic, readRawConfig } = await import('../src/services/config-store.js');
    const path = process.env.BOTS_CONFIG!;
    writeFileSync(path, profileBotJson());
    const before = readFileSync(path, 'utf8');
    const bad = JSON.parse(before);
    bad[0].readIsolation = true;
    await expect(writeRawConfigAtomic(path, bad)).rejects.toThrow('Codex profile');
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect((await readRawConfig(path))[0].readIsolation).toBeUndefined();
  });
});
