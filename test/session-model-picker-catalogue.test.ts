import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import * as registry from '../src/bot-registry.js';
import * as catalogue from '../src/services/model-catalog.js';
import { buildDefaultModelPickerCard, buildSessionModelPickerCard, defaultModelChoices, defaultModelPickerData, authorizeSessionPinModel, readSessionStrictModels, resolveConsistentDefaultPickerData, resolveEmptyModelHintKey, sessionModelChoices, sessionModelPickerData, showDefaultModelPicker } from '../src/im/lark/session-model-picker.js';
import { t } from '../src/i18n/index.js';
import { deferred } from './helpers/feedback-deferred.js';

const detectModelsMock = vi.fn();
const staticModelChoicesMock = vi.fn();
const readTraexModelLoadsMock = vi.fn();
let sharedProbeCanRun = true;
let probeThrowKey: string | null = null;
// R13：模拟 Claude settings modelPicker.replaceBuiltInOptions 的同源严格标记。
let liveReplaceBuiltIn = false;

vi.mock('../src/services/traex-model-load.js', () => ({
  readTraexModelLoads: (...args: any[]) => readTraexModelLoadsMock(...args),
}));

vi.mock('../src/services/model-catalog.js', () => ({
  detectModels: (...args: any[]) => detectModelsMock(...args),
  // 真实服务的 detectModelCatalog 返回与 models 同源的目录元数据；这里委托
  // detectModelsMock 的列表，并按测试开关附加 replace 严格标记。
  // Promise.resolve 兼容用例把 detectModelsMock 实现成同步返回数组的写法。
  detectModelCatalog: (...args: any[]) => Promise.resolve(detectModelsMock(...args)).then((models: any) => ({
    models: Array.isArray(models) ? models : [],
    ...(liveReplaceBuiltIn ? { claudePickerReplace: true } : {}),
  })),
  staticModelChoices: (...args: any[]) => staticModelChoicesMock(...args),
  mergeModelChoices: (staticChoices: readonly string[], live: readonly string[] | null) => ({
    models: [...new Set(live && live.length > 0 ? live : staticChoices)],
    source: live && live.length > 0 ? 'live' : 'static',
  }),
}));

vi.mock('../src/dashboard/model-catalog-request.js', () => ({
  modelCatalogProbeContext: (key: string, botConfig?: any) => {
    if (probeThrowKey && key === probeThrowKey) throw new Error('未知 CLI 选择项');
    return {
      cliId: key,
      runtimeExecutable: undefined,
      runtimeContext: 'probe-context',
      // 与真实 probe 同源：Bot env 叠进 probeEnv，env 内容参与 fingerprint，
      // 使 TRAE_HOME/网关等环境切换能被快照键捕获。
      probeEnv: { ...(botConfig?.env ?? {}) },
      probeSettingsEnv: {},
      configDir: botConfig?.cliConfigDir,
      // 与真实 probe 的 runtimeExecutable 同源：启动器覆盖变化要能被快照键捕获。
      runtimeExecutable: botConfig?.cliRuntime?.executable ?? botConfig?.cliPathOverride,
      fingerprint: JSON.stringify(botConfig?.env ?? {}),
      canProbe: sharedProbeCanRun,
    };
  },
}));
const app = 'session-model-catalogue-test';
let bot: any;

beforeEach(() => {
  sharedProbeCanRun = true;
  probeThrowKey = null;
  liveReplaceBuiltIn = false;
  bot = {
    larkAppId: app,
    cliId: 'claude-code',
    backendType: 'tmux',
    model: 'configured-model',
    customModels: ['gateway/custom'],
  };
  detectModelsMock.mockReset();
  detectModelsMock.mockResolvedValue(['live-model']);
  staticModelChoicesMock.mockReset();
  staticModelChoicesMock.mockReturnValue(['static-model']);
  readTraexModelLoadsMock.mockReset();
  readTraexModelLoadsMock.mockResolvedValue(null);
  vi.spyOn(catalogue, 'detectModels').mockImplementation(detectModelsMock);
  vi.spyOn(catalogue, 'staticModelChoices').mockImplementation(staticModelChoicesMock);
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot, resolvedAllowedUsers: ['ou_owner'] }) as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function sessionFixture() {
  return {
    larkAppId: app,
    activeModel: 'observed-model',
    session: {
      larkAppId: app,
      cliId: 'claude-code',
      backendType: 'tmux',
      agentFrozen: true,
      model: 'observed-model',
    },
  } as any;
}

it('matching sessions probe their runtime and include configured custom models', async () => {
  const models = await sessionModelChoices(sessionFixture());

  expect(detectModelsMock).toHaveBeenCalledTimes(1);
  expect(detectModelsMock.mock.calls[0][0]).toBe('claude-code');
  expect(models).toEqual(['gateway/custom', 'configured-model', 'observed-model', 'live-model']);
});

it('TTADK Codex sessions and defaults use the gateway catalogue with the Bot environment', async () => {
  bot.cliId = 'codex';
  bot.wrapperCli = 'ttadk codex';
  bot.env = { TTADK_CATALOG_TEST: 'bot-env' };
  const session = sessionFixture();
  session.session.cliId = 'codex';
  session.session.wrapperCli = bot.wrapperCli;
  detectModelsMock.mockResolvedValue(['gateway/live-model']);

  expect(await sessionModelChoices(session)).toEqual([
    'gateway/custom', 'configured-model', 'observed-model', 'gateway/live-model',
  ]);
  expect(await defaultModelChoices(app)).toEqual([
    'gateway/custom', 'configured-model', 'gateway/live-model',
  ]);
  expect(detectModelsMock).toHaveBeenCalledTimes(2);
  for (const [key, opts] of detectModelsMock.mock.calls) {
    expect(key).toBe('ttadk-x-codex');
    expect(opts.probeEnv).toEqual(bot.env);
  }
});

it.each(['claude-code', 'cursor'])('offers only configured model IDs in both menus for %s', async (cliId) => {
  bot.cliId = cliId;
  bot.customModelsOnly = true;
  bot.customModels = ['gateway/second', 'gateway/first'];
  const session = sessionFixture();
  session.session.cliId = cliId;
  session.session.modelPin = { model: 'previous-pin' };

  expect(await sessionModelChoices(session)).toEqual(['gateway/second', 'gateway/first']);
  expect((await defaultModelPickerData(app)).models).toEqual(['gateway/second', 'gateway/first']);
  expect(detectModelsMock).not.toHaveBeenCalled();
});

it('keeps the default clear action and omits an empty session dropdown in strict mode', async () => {
  bot.cliId = 'cursor';
  bot.customModelsOnly = true;
  bot.customModels = undefined;

  const session = sessionFixture();
  session.session.cliId = 'cursor';
  const sessionModels = await sessionModelChoices(session);
  expect(sessionModels).toEqual([]);
  const sessionCard = JSON.parse(buildSessionModelPickerCard(session, 'root', sessionModels, session.activeModel, 'en'));
  const sessionActions = sessionCard.elements.flatMap((element: any) => element.actions ?? []);
  expect(sessionActions.some((action: any) => action.value?.action === 'reply_model_pick')).toBe(false);

  const reply = vi.fn(async (_rootId: string, _content: string, _type?: string) => 'om_card');
  await showDefaultModelPicker(app, 'root', 'ou_owner', reply, 'en');
  const card = JSON.parse(reply.mock.calls[0][1]);
  const select = card.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'models_default_pick');
  expect(select.options.map((option: any) => option.value)).toEqual(['__unset__']);
  expect(select.placeholder.content).toBe('configured-model');
  expect(select.initial_option).toBeUndefined();
});

it.each(['runtime', 'persisted', 'init-config'] as const)('adopt sessions keep their own catalogue instead of the bot strict list: %s', async marker => {
  bot.cliId = 'codex';
  bot.customModelsOnly = true;
  bot.customModels = ['gateway/custom'];
  const ds = sessionFixture();
  ds.session.cliId = 'codex';
  if (marker === 'runtime') ds.adoptedFrom = { cliId: 'codex' };
  if (marker === 'persisted') ds.session.adoptedFrom = { cliId: 'codex' };
  if (marker === 'init-config') ds.initConfig = { adoptMode: true };

  expect(await sessionModelChoices(ds)).toEqual(['observed-model', 'static-model']);
  expect(detectModelsMock).not.toHaveBeenCalled();
});

const pickerScopes = ['session', 'default'] as const;

function pickerData(scope: typeof pickerScopes[number]) {
  const ds = sessionFixture();
  ds.session.cliId = bot.cliId;
  return scope === 'session' ? sessionModelPickerData(ds) : defaultModelPickerData(app);
}

it.each(pickerScopes)('restores live choices in the %s menu when custom-only mode ends during a load query', async scope => {
  bot.cliId = 'traex';
  bot.customModelsOnly = true;
  const load = deferred<Map<string, number>>();
  readTraexModelLoadsMock.mockReturnValueOnce(load.promise);

  const pending = pickerData(scope);
  expect(readTraexModelLoadsMock).toHaveBeenCalledTimes(1);
  bot.customModelsOnly = false;
  load.resolve(new Map());

  const { models } = await pending;
  expect(models).toContain('live-model');
  expect(models[0]).toBe('gateway/custom');
});

it.each(pickerScopes)('uses the latest custom list in the %s menu when only the list changes', async scope => {
  bot.cliId = 'traex';
  bot.customModelsOnly = true;
  const load = deferred<Map<string, number>>();
  readTraexModelLoadsMock.mockReturnValueOnce(load.promise);

  const pending = pickerData(scope);
  bot.customModels = ['gateway/new'];
  load.resolve(new Map());

  expect((await pending).models).toEqual(['gateway/new']);
  expect(detectModelsMock).not.toHaveBeenCalled();
});

it.each(pickerScopes)('discards old %s choices and load when TRAE_HOME changes behind the same CLI', async scope => {
  bot.cliId = 'traex';
  bot.env = { TRAE_HOME: '/profiles/first' };
  const oldLoad = deferred<Map<string, number>>();
  readTraexModelLoadsMock.mockReturnValueOnce(oldLoad.promise).mockResolvedValue(new Map([['shared', 7]]));
  detectModelsMock.mockImplementation((_key, opts) => [opts.probeEnv.TRAE_HOME.split('/').pop(), 'shared']);

  const pending = pickerData(scope);
  expect(readTraexModelLoadsMock).toHaveBeenCalledTimes(1);
  bot.env = { TRAE_HOME: '/profiles/second' };
  oldLoad.resolve(new Map([['shared', 82]]));

  const { models, load } = await pending;
  expect(models).toContain('second');
  expect(models).not.toContain('first');
  expect(load.loads?.get('shared')).toBe(7);
});

it.each([
  { cliId: 'claude-code', before: { cliPathOverride: '/launchers/first' }, after: { cliPathOverride: '/launchers/second' } },
  // A command literally named "default" shares the runtimeContext suffix of the built-in executable.
  { cliId: 'codex', before: {}, after: { cliRuntime: { id: 'alternate', executable: 'default' } } },
])('rechecks the $cliId launcher during selection without starting a load query', async ({ cliId, before, after }) => {
  const ds = sessionFixture();
  bot.cliId = ds.session.cliId = cliId;
  ds.session.agentFrozen = false;
  Object.assign(bot, before);
  const catalogue = deferred<string[]>();
  detectModelsMock.mockReturnValueOnce(catalogue.promise).mockResolvedValueOnce(['replacement-model']);

  const pending = sessionModelChoices(ds);
  expect(detectModelsMock).toHaveBeenCalledTimes(1);
  Object.assign(bot, after);
  catalogue.resolve(['retired-model']);

  const models = await pending;
  expect(models).toContain('replacement-model');
  expect(models).not.toContain('retired-model');
  expect(readTraexModelLoadsMock).not.toHaveBeenCalled();
});

// Kimi R2（review 6190984956 P1）：默认菜单路径的快照必须包含启动器可执行
// 身份；查询在途切换 cliPathOverride 时要重查，不能发出旧 executable 的候选。
it('default menu rechecks the launcher executable during selection (P1 regression)', async () => {
  bot.cliId = 'codex';
  Object.assign(bot, { cliPathOverride: '/launchers/first' });
  const catalogue = deferred<string[]>();
  detectModelsMock.mockReturnValueOnce(catalogue.promise).mockResolvedValueOnce(['second-only']);

  const pending = defaultModelPickerData(app);
  expect(detectModelsMock).toHaveBeenCalledTimes(1);
  Object.assign(bot, { cliPathOverride: '/launchers/second' });
  catalogue.resolve(['first-only']);

  const result = await pending;
  expect(result).not.toBeNull();
  expect(result!.models).toContain('second-only');
  expect(result!.models).not.toContain('first-only');
});

// Kimi R2（review 6190984956 P2）：默认模型值参与装配代际；负载查询窗口内
// 切换 config.model 后，不得把旧默认模型留在候选里。
it('default menu does not keep the old default model when config.model changes in the load window (P2 regression)', async () => {
  bot.cliId = 'traex';
  bot.model = 'old-default';
  const catalogueGate = deferred<string[]>();
  detectModelsMock.mockReturnValueOnce(catalogueGate.promise).mockResolvedValue(['live-only']);
  const load = deferred<Map<string, number>>();
  readTraexModelLoadsMock.mockReturnValueOnce(load.promise);

  const pending = defaultModelPickerData(app);
  expect(readTraexModelLoadsMock).toHaveBeenCalledTimes(1);
  // 先让目录分支完成探测与装配（此刻 config.model 仍是 old-default），
  // 负载查询继续挂起，再切换默认模型并释放旧负载。
  catalogueGate.resolve(['live-only']);
  await new Promise(resolve => setTimeout(resolve, 5));
  bot.model = 'new-default';
  load.resolve(new Map());

  const result = await pending;
  expect(result).not.toBeNull();
  expect(result!.models).toContain('new-default');
  expect(result!.models).not.toContain('old-default');
});

// Kimi R3（review 6191149907）：默认代际签名必须包含负载探针的实际启用条件。
// TraeX 本地 tmux 后端的负载查询在途时切到 remote-runner（远程后端不跑本地
// TraeX 负载探针），旧负载（含百分比/快照时间）不得被采用，应显示负载未知。
it('default menu drops stale TraeX load when backend switches to remote during the load window (R3 load-enable regression)', async () => {
  bot.cliId = 'traex';
  bot.backendType = 'tmux';
  detectModelsMock.mockResolvedValue(['live-only']);
  const oldLoad = deferred<Map<string, number>>();
  readTraexModelLoadsMock.mockReturnValueOnce(oldLoad.promise).mockResolvedValue(new Map([['shared', 7]]));

  const pending = defaultModelPickerData(app);
  expect(readTraexModelLoadsMock).toHaveBeenCalledTimes(1);
  bot.backendType = 'remote-runner';
  oldLoad.resolve(new Map([['live-only', 42]]));

  const result = await pending;
  expect(result).not.toBeNull();
  expect(result!.load.loads).toBeNull();
  expect(result!.load.checkedAt).toBeNull();
  expect(result!.load.loads?.get('live-only')).toBeUndefined();
});

it('discards both obsolete session replies when the retry also overlaps a runtime change', async () => {
  bot.cliId = 'traex';
  let revision = 0;
  detectModelsMock.mockImplementation(() => {
    const old = revision++;
    if (old >= 2) return ['third-probe'];
    bot.env = { TRAE_HOME: `/profiles/${revision}` };
    bot.customModels = [`configured-${revision}`];
    return [`live-${old}`];
  });
  readTraexModelLoadsMock.mockResolvedValue(new Map([['shared', 75]]));

  const ds = sessionFixture();
  ds.session.cliId = 'traex';
  const result = await sessionModelPickerData(ds);
  // 两轮查询的输入代际都在变：稳定收敛失败，全部旧 live 回复丢弃，只保留
  // 最新配置列表/当前模型/会话观测模型与静态目录；负载置未知且 canApply 为假。
  expect(result.models).toEqual(['configured-2', 'configured-model', 'observed-model', 'static-model']);
  expect(result.load).toEqual({ loads: null, checkedAt: null });
  expect(result.canApply()).toBe(false);
});

it('共享上下文判定数据根已重定向时，会话选择器不调用 live 目录', async () => {
  // 合并后 model-catalog-request 在本文件由 mock 提供：用 sharedProbeCanRun=false
  // 模拟 probe 上下文因数据根重定向/隔离而判定不可探（真实 redirect 边界由
  // model-catalog-request 自身的测试覆盖）。
  sharedProbeCanRun = false;
  const models = await sessionModelChoices(sessionFixture());

  expect(detectModelsMock).not.toHaveBeenCalled();
  expect(models).not.toContain('live-model');
  expect(models).toContain('static-model');
});

it.each([false, true])('runtime-deviating launch snapshots use their own choices (customModelsOnly: %s)', async (customModelsOnly) => {
  bot.customModelsOnly = customModelsOnly;
  const ds = sessionFixture();
  ds.session.cliLaunchSnapshot = {
    version: 1,
    state: 'resolved',
    entryId: 'claude-code',
    cliId: 'claude-code',
    cliRuntime: null,
    cliPathOverride: '/snapshot/claude',
    wrapperCli: null,
    cliLaunchMode: null,
    model: null,
    reasoningEffort: null,
    launchShell: null,
    startupCommands: [],
  };

  const models = await sessionModelChoices(ds);

  expect(detectModelsMock).not.toHaveBeenCalled();
  expect(staticModelChoicesMock).toHaveBeenCalledWith('claude-code');
  expect(models).toEqual(['observed-model', 'static-model']);
  expect(models).not.toContain('gateway/custom');
  expect(models).not.toContain('configured-model');
});

it('Bot 默认与会话模型选择器完整保留带冒号的自定义模型 ID（如 team-plan:62:gpt-6-2-sol）', async () => {
  const colonModels = [
    'agent-plan:0:doubao-seed-evolving-latest-version',
    'team-plan:62:gpt-6-2-sol',
  ];
  bot.customModels = undefined;
  bot.model = undefined;
  detectModelsMock.mockResolvedValue(colonModels);

  const session = sessionFixture();
  session.activeModel = undefined;
  session.session.model = undefined;

  const sessionModels = await sessionModelChoices(session);
  expect(sessionModels).toEqual(colonModels);
  const sessionCard = JSON.parse(buildSessionModelPickerCard(session, 'root', sessionModels, undefined, 'zh'));
  const sessionSelect = sessionCard.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'reply_model_pick');
  expect(sessionSelect.options.map((option: any) => option.value)).toEqual(colonModels);

  const defaultModels = await defaultModelChoices(app);
  expect(defaultModels).toEqual(colonModels);
  const defaultCard = JSON.parse(buildDefaultModelPickerCard(app, defaultModels, undefined, 'zh', 'claude-code'));
  const defaultSelect = defaultCard.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'models_default_pick');
  expect(defaultSelect.options.map((option: any) => option.value)).toEqual(['__unset__', ...colonModels]);
});

it('带 cliConfigDir 的 Claude Bot 在会话与默认选择器中按该配置目录探测，不跨目录混用', async () => {
  bot.cliConfigDir = '/profiles/team-claude';
  bot.customModels = undefined;
  bot.model = undefined;
  detectModelsMock.mockResolvedValue(['team-plan:62:gpt-6-2-sol']);

  const matchingSession = sessionFixture();
  matchingSession.activeModel = undefined;
  matchingSession.session.model = undefined;
  matchingSession.session.cliConfigDir = '/profiles/team-claude';

  expect(await sessionModelChoices(matchingSession)).toEqual(['team-plan:62:gpt-6-2-sol']);
  expect(detectModelsMock).toHaveBeenLastCalledWith('claude-code', expect.objectContaining({
    probeConfigDir: '/profiles/team-claude',
  }));

  expect(await defaultModelChoices(app)).toEqual(['team-plan:62:gpt-6-2-sol']);
  expect(detectModelsMock).toHaveBeenLastCalledWith('claude-code', expect.objectContaining({
    probeConfigDir: '/profiles/team-claude',
  }));

  detectModelsMock.mockClear();
  const mismatchedSession = sessionFixture();
  mismatchedSession.activeModel = undefined;
  mismatchedSession.session.model = undefined;
  mismatchedSession.session.cliConfigDir = '/profiles/other-claude';
  expect(await sessionModelChoices(mismatchedSession)).toEqual(['static-model']);
  expect(detectModelsMock).not.toHaveBeenCalled();
});

it('探测 pending 期间管理员切换 cliConfigDir 时，默认卡片不串用旧配置目录的模型', async () => {
  bot.cliId = 'claude-code';
  bot.cliConfigDir = '/profiles/profile-a';
  bot.customModels = undefined;
  bot.model = undefined;

  // 第一次探测在 A 目录上挂起（由测试控制返回旧模型）；目录切换会触发
  // defaultModelPickerData 的代际重试，后续探测立即返回安全静态候选。
  let resolveProbe: (models: string[]) => void = () => {};
  let markProbeStarted: () => void = () => {};
  const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve; });
  let probeCalls = 0;
  detectModelsMock.mockImplementation(() => {
    probeCalls += 1;
    if (probeCalls === 1) {
      return new Promise<string[]>(resolve => {
        resolveProbe = resolve;
        markProbeStarted();
      });
    }
    return Promise.resolve(['static-model']);
  });

  const reply = vi.fn(async (_rootId: string, _content: string, _type?: string) => 'om_card');
  const cardPromise = showDefaultModelPicker(app, 'root', 'ou_owner', reply, 'zh');
  await probeStarted;

  // 探测返回前，管理员把同一 Bot 的配置目录从 A 切到 B。
  bot.cliConfigDir = '/profiles/profile-b';
  resolveProbe(['profile-a-model']);

  await cardPromise;
  expect(reply).toHaveBeenCalledTimes(1);
  const card = JSON.parse(reply.mock.calls[0][1]);
  const select = card.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'models_default_pick');
  const values = select.options.map((option: any) => option.value);
  // 旧目录的 live 结果必须被丢弃，不能渲染进当前（B 目录）配置的卡片。
  expect(values).not.toContain('profile-a-model');
  // 正对照：当前 key 的静态候选仍正常渲染，证明是旧结果被隔离而非整条选择器失败。
  expect(values).toContain('static-model');
});

it('探测 pending 期间共享 probe 上下文变为禁探（如开启 readIsolation）时丢弃旧目录结果', async () => {
  bot.cliId = 'claude-code';
  bot.cliConfigDir = '/profiles/profile-a';
  bot.customModels = undefined;
  bot.model = undefined;
  sharedProbeCanRun = true;

  let resolveProbe: (models: string[]) => void = () => {};
  let markStarted: () => void = () => {};
  const probeStarted = new Promise<void>(resolve => { markStarted = resolve; });
  detectModelsMock.mockImplementation(() => new Promise<string[]>(resolve => {
    resolveProbe = resolve;
    markStarted();
  }));

  const pending = defaultModelChoices(app);
  await probeStarted;

  // 探测在途：管理员开启 readIsolation，共享 modelCatalogProbeContext 对当前配置变为禁探。
  sharedProbeCanRun = false;
  resolveProbe(['profile-a-model']);

  const models = await pending;
  expect(models).not.toContain('profile-a-model');
  expect(models).toContain('static-model');
});

it('默认模型卡片的 action 值携带渲染时的 cliConfigDir 代际', () => {
  const card = JSON.parse(buildDefaultModelPickerCard(
    app, ['team-plan:62:gpt-6-2-sol'], undefined, 'zh', 'claude-code', undefined, null, false, '/profiles/team-claude',
  ));
  const modelSelect = card.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'models_default_pick');
  expect(modelSelect.value.cli_config_dir).toBe('/profiles/team-claude');

  const effortSelect = card.elements.flatMap((element: any) => element.actions ?? [])
    .find((action: any) => action.value?.action === 'models_default_effort_pick');
  // 无 reasoning 控制时 effort 选择器不渲染；若渲染则同样携带代际。
  if (effortSelect) expect(effortSelect.value.cli_config_dir).toBe('/profiles/team-claude');
});

it('defaultModelPickerData 在加载期间 cliConfigDir 变化时按新代际重试，不返回旧目录模型', async () => {
  bot.cliId = 'claude-code';
  bot.cliConfigDir = '/profiles/a';
  bot.customModels = undefined;
  bot.model = undefined;

  let resolveFirst!: (models: string[]) => void;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
  let call = 0;
  detectModelsMock.mockImplementation(() => {
    call += 1;
    if (call === 1) {
      markFirstStarted();
      return new Promise<string[]>(resolve => { resolveFirst = resolve; });
    }
    return Promise.resolve(['b-only-model']);
  });

  const pending = defaultModelPickerData(app);
  await firstStarted;
  // 加载在途切换配置目录 A→B（getBot mock 返回同一个 bot 对象）。
  bot.cliConfigDir = '/profiles/b';
  resolveFirst(['a-only-model']);

  const data = await pending;
  expect(data.cliConfigDir).toBe('/profiles/b');
  expect(data.models).toEqual(['b-only-model']);
  expect(detectModelsMock).toHaveBeenCalledTimes(2);
});

describe('resolveConsistentDefaultPickerData 渲染前代际收敛', () => {
  const fakeData = (cliConfigDir: string, models: string[] = ['m']) => ({
    models, load: null, customModelsOnly: false, cliConfigDir,
  } as any);

  it('首次不一致时有界重取并收敛到新代际', async () => {
    const fetchData = vi.fn()
      .mockResolvedValueOnce(fakeData('B', ['b-only']))
      .mockResolvedValueOnce(fakeData('C', ['c-only']));
    const readDir = vi.fn().mockReturnValueOnce('C').mockReturnValue('C');
    const r = await resolveConsistentDefaultPickerData('app', fetchData, readDir, 3);
    expect(r).not.toBeNull();
    expect(r!.cliConfigDir).toBe('C');
    expect(r!.data.models).toEqual(['c-only']);
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('持续不一致时耗尽重试并返回 null（调用方提示卡片变更）', async () => {
    const fetchData = vi.fn().mockResolvedValue(fakeData('B'));
    const readDir = vi.fn().mockReturnValue('C');
    const r = await resolveConsistentDefaultPickerData('app', fetchData, readDir, 2);
    expect(r).toBeNull();
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('首次即一致时不重取', async () => {
    const fetchData = vi.fn().mockResolvedValue(fakeData('A'));
    const readDir = vi.fn().mockReturnValue('A');
    const r = await resolveConsistentDefaultPickerData('app', fetchData, readDir);
    expect(r!.cliConfigDir).toBe('A');
    expect(fetchData).toHaveBeenCalledTimes(1);
  });
});

it('内层配置持续变化超过预算时返回 null（不返回未验证的最后一代），不无限挂起', async () => {
  bot.cliId = 'claude-code';
  bot.cliConfigDir = '/profiles/a';
  // configured/custom 来源非空，模拟 D 代配置；目录逐次推进到 E 代。
  bot.customModels = ['custom-d'];
  bot.model = 'model-d';
  let calls = 0;
  detectModelsMock.mockImplementation(async () => {
    calls += 1;
    // 每次 load 探测期间把目录推进到新代际，使内层快照持续不稳定。
    bot.cliConfigDir = `/profiles/churn-${calls}`;
    return ['live-d'];
  });

  const data = await defaultModelPickerData(app);
  // 有界终止即可：调用次数不超过内层预算（不钉死具体次数，避免复制内部常量）；
  // 旧的无界 for(;;) 会让本测试超时。
  expect(calls).toBeGreaterThan(0);
  expect(calls).toBeLessThanOrEqual(4);
  expect(data).toBeNull();
});

it('await 后重判 probe 上下文抛错（未知恢复 CLI）时 fail-soft 回退静态候选', async () => {
  probeThrowKey = 'removed-cli';
  bot.cliId = 'removed-cli';
  bot.customModels = undefined;
  bot.model = undefined;

  const models = await defaultModelChoices(app);
  expect(models).toContain('static-model');
  expect(models).not.toContain('live-model');
});

describe('R13 replaceBuiltInOptions 严格目录贯穿最终选择器', () => {
  it('默认选择器：replace 仅声明 custom-model 且 Bot 旧值为 opus 时，只渲染声明项，旧值仅作占位状态', async () => {
    bot.cliId = 'claude-code';
    bot.cliConfigDir = '/profiles/replace';
    bot.model = 'opus';
    bot.customModels = undefined;
    liveReplaceBuiltIn = true;
    detectModelsMock.mockResolvedValue(['custom-model']);

    // 行为断言 1：解析出的目录不含任何 fallback 回灌的内置/配置旧值。
    await expect(defaultModelChoices(app)).resolves.toEqual(['custom-model']);

    const data = await defaultModelPickerData(app);
    expect(data).not.toBeNull();
    expect(data!.replaceBuiltIn).toBe(true);
    expect(data!.models).toEqual(['custom-model']);
    expect(data!.cliConfigDir).toBe('/profiles/replace');

    // 行为断言 2：实际发出的默认卡片选项严格 = 清除项 + 声明项；opus 不可选、
    // 不成为 initial_option，只出现在 placeholder（当前值状态文本）。
    const reply = vi.fn(async (_rootId: string, _content: string, _type?: string) => 'om_card');
    await showDefaultModelPicker(app, 'root', 'ou_owner', reply, 'zh');
    expect(reply).toHaveBeenCalledTimes(1);
    const card = JSON.parse(reply.mock.calls[0][1]);
    const select = card.elements.flatMap((element: any) => element.actions ?? [])
      .find((action: any) => action.value?.action === 'models_default_pick');
    expect(select.options.map((option: any) => option.value)).toEqual(['__unset__', 'custom-model']);
    expect(select.options.some((option: any) => option.value === 'opus')).toBe(false);
    expect(select.placeholder.content).toBe('opus');
    expect(select.initial_option).toBeUndefined();
    expect(select.value.cli_config_dir).toBe('/profiles/replace');
  });

  it('会话选择器：replace 严格目录下 configured/active/pinned 旧值都不回灌为选项', async () => {
    bot.cliId = 'claude-code';
    bot.cliConfigDir = '/profiles/replace';
    bot.model = 'opus';
    bot.customModels = undefined;
    liveReplaceBuiltIn = true;
    detectModelsMock.mockResolvedValue(['custom-model']);

    const session = sessionFixture();
    session.activeModel = 'opus';
    session.session.model = 'opus';
    session.session.cliConfigDir = '/profiles/replace';
    session.session.modelPin = { model: 'opus', source: 'card', setBy: 'ou_owner', setAt: '2026-12-03T00:00:00.000Z' };

    const models = await sessionModelChoices(session);
    expect(models).toEqual(['custom-model']);

    const card = JSON.parse(buildSessionModelPickerCard(
      session, 'root', models, 'opus', 'zh', 'session_model_pick',
    ));
    const select = card.elements.flatMap((element: any) => element.actions ?? [])
      .find((action: any) => action.value?.action === 'session_model_pick');
    expect(select.options.map((option: any) => option.value)).toEqual(['custom-model']);
    expect(select.options.some((option: any) => option.value === 'opus')).toBe(false);
    expect(select.placeholder.content).toContain('opus');
    expect(select.initial_option).toBeUndefined();
  });

  it('正对照：replace 标记缺失（append 语义）时 configured 旧值仍按既有合并进入选项', async () => {
    bot.cliId = 'claude-code';
    bot.cliConfigDir = '/profiles/replace';
    bot.model = 'opus';
    bot.customModels = undefined;
    liveReplaceBuiltIn = false;
    detectModelsMock.mockResolvedValue(['custom-model']);

    const models = await defaultModelChoices(app);
    expect(models).toContain('custom-model');
    expect(models).toContain('opus');
  });
});

describe('R18 readSessionStrictModels 写 pin 前新鲜复核', () => {
  it('按会话 probe 上下文返回当前 replace 名单；canProbe=false 或无 replace 时为 null', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4370-session-strict-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'session-custom' }] },
    }));
    bot.cliConfigDir = root;
    const session = sessionFixture();
    session.session.cliConfigDir = root;
    try {
      expect(readSessionStrictModels(session)).toEqual(['session-custom']);

      sharedProbeCanRun = false;
      expect(readSessionStrictModels(session)).toBeNull();
      sharedProbeCanRun = true;

      writeFileSync(join(root, 'settings.json'), JSON.stringify({
        modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'session-custom' }] },
      }));
      expect(readSessionStrictModels(session)).toBeNull();
    } finally {
      sharedProbeCanRun = true;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R19 readSessionStrictModels customOnly 优先级', () => {
  it('Bot customModelsOnly 生效时返回 null（不叠加 settings replace 名单）', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4370-r19-session-strict-'));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'settings-model' }] },
    }));
    bot.cliConfigDir = root;
    bot.customModelsOnly = true;
    bot.customModels = ['team-model'];
    const session = sessionFixture();
    session.session.cliConfigDir = root;
    try {
      expect(readSessionStrictModels(session)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R20 readSessionStrictModels CLI/账户边界', () => {
  it('Codex 会话不套用 Claude replace 名单', () => {
    bot.cliId = 'codex';
    bot.customModels = undefined;
    const session = sessionFixture();
    session.session.cliId = 'codex';
    expect(readSessionStrictModels(session)).toBeNull();
  });

  it('会话 profile 与 Bot profile 不匹配（ctx.canProbe=false）时不读源/宿主名单', () => {
    const profileA = mkdtempSync(join(tmpdir(), 'pr4370-r20-profile-a-'));
    const profileB = mkdtempSync(join(tmpdir(), 'pr4370-r20-profile-b-'));
    // Bot 指向 A（A 有 replace 名单）；会话冻结在不匹配的 B。
    writeFileSync(join(profileA, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'profile-a-model' }] },
    }));
    bot.cliConfigDir = profileA;
    const session = sessionFixture();
    session.session.cliConfigDir = profileB;
    try {
      // 边界门控生效时必须为 null；若门控被摘除，下游会读到 Bot 的 A 名单而泄漏。
      expect(readSessionStrictModels(session)).toBeNull();
    } finally {
      rmSync(profileA, { recursive: true, force: true });
      rmSync(profileB, { recursive: true, force: true });
    }
  });
});

describe('R24 authorizeSessionPinModel 会话形态边界', () => {
  it('adopt 会话即使 Bot customModelsOnly 也不套用 Bot 名单（放行给 pin 写入器）', () => {
    bot.customModelsOnly = true;
    bot.customModels = ['team-model'];
    const ds = sessionFixture();
    (ds as any).adoptedFrom = { cliId: 'claude-code' };
    expect(authorizeSessionPinModel(ds, 'external-model')).toBeNull();
  });

  it('匹配的原生 Claude 会话在 customOnly 下按 Bot custom 名单拒绝', () => {
    bot.customModelsOnly = true;
    bot.customModels = ['team-model'];
    const ds = sessionFixture();
    expect(authorizeSessionPinModel(ds, 'team-model')).toBeNull();
    expect(authorizeSessionPinModel(ds, 'opus')).toEqual({ reason: 'model_not_in_custom_picker' });
  });
});

describe('R26 冻结原生 Claude 会话读写配置根同源', () => {
  it('agentFrozen 且无会话配置根（matchesBot=false/canProbe=true）时写前复核读会话自身宿主根，不读 Bot profile', () => {
    // Kimi R25 review 6163394352 阻断 1：原生 /cli 冻结会话不继承 Bot 的
    // cliConfigDir，卡片读侧以 undefined botConfig 探测宿主根（host-only）；
    // 写侧若仍传 Bot config 会读到 Bot profile 的 bot-only，造成名单倒置。
    const botRoot = mkdtempSync(join(tmpdir(), 'pr4370-r26-bot-root-'));
    const hostHome = mkdtempSync(join(tmpdir(), 'pr4370-r26-host-home-'));
    writeFileSync(join(botRoot, 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'bot-only' }] },
    }));
    mkdirSync(join(hostHome, '.claude'), { recursive: true });
    writeFileSync(join(hostHome, '.claude', 'settings.json'), JSON.stringify({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'host-only' }] },
    }));
    bot.cliConfigDir = botRoot;
    // sessionFixture 默认 agentFrozen:true 且不带 session.cliConfigDir：
    // ctx = { key:'claude-code', matchesBot:false, canProbe:true, configDir:undefined }。
    const session = sessionFixture();
    const savedHome = process.env.HOME;
    process.env.HOME = hostHome;
    try {
      expect(readSessionStrictModels(session)).toEqual(['host-only']);
      // 卡片列出的会话根声明模型必须可写。
      expect(authorizeSessionPinModel(session, 'host-only')).toBeNull();
      // Bot profile 里的模型不属于该冻结会话的配置根，必须拒绝（倒置修复）。
      expect(authorizeSessionPinModel(session, 'bot-only')).toEqual({ reason: 'config_selection_changed' });
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(botRoot, { recursive: true, force: true });
      rmSync(hostHome, { recursive: true, force: true });
    }
  });
});


it('probes live Codex models from the configured Home for both session and default menus', async () => {
  bot.cliId = 'codex';
  bot.cliConfigDir = '/profiles/codex-a';
  bot.customModels = [];
  const ds = sessionFixture();
  Object.assign(ds.session, { cliId: 'codex', cliConfigDir: '/profiles/codex-a', agentFrozen: true });
  expect(await sessionModelChoices(ds)).toContain('live-model');
  expect(await defaultModelChoices(app)).toContain('live-model');
  expect(detectModelsMock).toHaveBeenCalled();
});

describe('Relay 空模型卡的 /modelpin 指引', () => {
  function relaySession() {
    bot.cliId = 'relay';
    bot.model = undefined;
    bot.customModels = undefined;
    bot.customModelsOnly = undefined;
    const ds = sessionFixture();
    ds.session.cliId = 'relay';
    // 复现环境的 Relay Bot 没有配置默认 model，会话也没有观测模型。
    ds.activeModel = undefined;
    ds.session.model = undefined;
    return ds;
  }

  function hintMarkdown(cardJson: string): string {
    const card = JSON.parse(cardJson);
    const markdowns = card.elements
      .filter((element: any) => element.tag === 'markdown')
      .map((element: any) => element.content as string);
    // 标题是第一条 markdown；空目录指引是分支里的最后一条 markdown。
    return markdowns[markdowns.length - 1];
  }

  function selectOptions(cardJson: string): any[] {
    const card = JSON.parse(cardJson);
    const select = card.elements.flatMap((element: any) => element.actions ?? [])
      .find((action: any) => action?.tag === 'select_static');
    return select?.options ?? [];
  }

  it('普通受管 Relay 空目录解析到 /modelpin 指引键', () => {
    expect(resolveEmptyModelHintKey(relaySession())).toBe('card.reply_actions.model_empty_relay_pin');
  });

  it.each(['zh', 'en'] as const)('空卡（%s）把用户引向话题内 /modelpin，而不是终端原生 /model', (loc) => {
    const ds = relaySession();
    const card = buildSessionModelPickerCard(ds, 'root', [], undefined, loc);
    expect(hintMarkdown(card)).toBe(t('card.reply_actions.model_empty_relay_pin', undefined, loc));
    const rendered = JSON.stringify(card);
    expect(rendered).toContain('/modelpin');
    // 旧的「去终端用 /model」整句只属于通用空目录键，Relay 受管会话不应再出现。
    expect(rendered).not.toContain(loc === 'zh' ? '在终端内使用 /model' : 'use /model inside the terminal');
  });

  it('接管 Relay 会话不继承 Bot 形态，仍走终端原生 /model 通用指引', () => {
    const ds = relaySession();
    ds.adoptedFrom = { cliId: 'relay' };
    expect(resolveEmptyModelHintKey(ds)).toBe('card.reply_actions.model_empty');
    const card = buildSessionModelPickerCard(ds, 'root', [], undefined, 'zh');
    expect(hintMarkdown(card)).toBe(t('card.reply_actions.model_empty', undefined, 'zh'));
    expect(JSON.stringify(card)).toContain('在终端内使用 /model');
    expect(JSON.stringify(card)).not.toContain('/modelpin');
  });

  it('customModelsOnly 空名单优先走自定义空列表指引', () => {
    const ds = relaySession();
    bot.customModelsOnly = true;
    bot.customModels = [];
    expect(resolveEmptyModelHintKey(ds)).toBe('card.reply_actions.custom_models_empty');
    const card = buildSessionModelPickerCard(ds, 'root', [], undefined, 'zh');
    expect(hintMarkdown(card)).toBe(t('card.reply_actions.custom_models_empty', undefined, 'zh'));
  });

  it('非 Relay CLI 的空目录仍用通用终端 /model 指引', () => {
    bot.cliId = 'cursor';
    const ds = sessionFixture();
    ds.session.cliId = 'cursor';
    expect(resolveEmptyModelHintKey(ds)).toBe('card.reply_actions.model_empty');
  });

  it('复现回归：Relay 配置两项 customModels 后，选择器与卡片下拉恰好列出这两项', async () => {
    detectModelsMock.mockResolvedValue([]);
    staticModelChoicesMock.mockReturnValue([]);
    const ds = relaySession();
    bot.customModels = ['model_api/seed-a', 'model_api/gateway-b'];

    const choices = await sessionModelChoices(ds);
    expect(choices).toEqual(['model_api/seed-a', 'model_api/gateway-b']);

    const card = buildSessionModelPickerCard(ds, 'root', choices, undefined, 'zh');
    expect(selectOptions(card).map((option: any) => option.value))
      .toEqual(['model_api/seed-a', 'model_api/gateway-b']);
  });

  it('Relay 未开 customModelsOnly 时 /modelpin 接受网关公布的任意完整 ID（含 /）', () => {
    const ds = relaySession();
    expect(authorizeSessionPinModel(ds, 'model_api/seed-serving-20261128')).toBeNull();
  });

  it('Relay 在 customModelsOnly 下 /modelpin 授权与卡片名单同源：名单内放行、名单外拒绝', () => {
    const ds = relaySession();
    bot.customModelsOnly = true;
    bot.customModels = ['model_api/seed-a', 'model_api/gateway-b'];
    expect(authorizeSessionPinModel(ds, 'model_api/seed-a')).toBeNull();
    expect(authorizeSessionPinModel(ds, 'model_api/gateway-b')).toBeNull();
    expect(authorizeSessionPinModel(ds, 'model_api/evil-gateway'))
      .toEqual({ reason: 'model_not_in_custom_picker' });
  });

  it('Cursor 等非 Claude 选择键在 customModelsOnly 下同样按 Bot 名单约束 /modelpin', () => {
    bot.cliId = 'cursor';
    bot.customModelsOnly = true;
    bot.customModels = ['cursor-model-a'];
    const ds = sessionFixture();
    ds.session.cliId = 'cursor';
    expect(authorizeSessionPinModel(ds, 'cursor-model-a')).toBeNull();
    expect(authorizeSessionPinModel(ds, 'other-gateway-model'))
      .toEqual({ reason: 'model_not_in_custom_picker' });
  });

  it('接管的 Relay 会话即使 Bot 开了 customModelsOnly 也不套用 Bot 名单（沿用 adopt 边界）', () => {
    const ds = relaySession();
    bot.customModelsOnly = true;
    bot.customModels = ['model_api/seed-a'];
    ds.adoptedFrom = { cliId: 'relay' };
    expect(authorizeSessionPinModel(ds, 'model_api/anything-else')).toBeNull();
  });
});

function legacyCodexPicker() {
  bot.cliId = 'codex';
  bot.customModelsOnly = true;
  bot.customModels = ['gateway/one', 'gateway/two'];
  const ds = sessionFixture();
  ds.session.cliId = 'codex';
  ds.session.cliInstanceBinding = {
    version: 1, source: 'legacy', instanceId: null, cliId: 'codex',
    codexHome: join(homedir(), '.codex'), authMode: 'global',
  };
  return ds;
}

it('keeps a global legacy Codex binding on the explicit custom-only catalogue without probing', async () => {
  const ds = legacyCodexPicker();
  const picker = await sessionModelPickerData(ds);
  expect(picker.models).toEqual(['gateway/one', 'gateway/two']);
  expect(picker.customModelsOnly).toBe(true);
  expect(picker.canApply()).toBe(true);
  expect(authorizeSessionPinModel(ds, 'gateway/one')).toBeNull();
  expect(authorizeSessionPinModel(ds, 'static-model')).toEqual({ reason: 'model_not_in_custom_picker' });
  const card = buildSessionModelPickerCard(ds, 'om_test', picker.models, 'gateway/one', 'zh');
  const select = JSON.parse(card).elements.flatMap((el: any) => el.actions ?? [])
    .find((action: any) => action.tag === 'select_static');
  expect(select.options.map((option: any) => option.value)).toEqual(picker.models);
  bot.customModels = ['gateway/two'];
  expect(picker.canApply()).toBe(false);
  expect(authorizeSessionPinModel(ds, 'gateway/one')).toEqual({ reason: 'model_not_in_custom_picker' });
  expect(detectModelsMock).not.toHaveBeenCalled();
});

it.each([
  'isolated', 'pool', 'profile', 'profile-name', 'dir', 'config-dir',
  'adopt', 'bot-env', 'auth-sync', 'wrapper', 'instance-id', 'append',
] as const)(
  'does not infer a shared Codex catalogue for %s', async reason => {
    const ds = legacyCodexPicker();
    const binding = ds.session.cliInstanceBinding;
    if (reason === 'isolated') binding.authMode = 'isolated';
    if (reason === 'pool') binding.source = 'pool';
    if (reason === 'profile') ds.session.codexProfileHome = '/other';
    if (reason === 'profile-name') {
      ds.session.codexProfile = 'p1';
      bot.codexProfile = 'p1';
    }
    if (reason === 'dir') binding.codexHome = '/other';
    if (reason === 'config-dir') {
      const dir = join(homedir(), '.codex');
      ds.session.cliConfigDir = dir;
      bot.cliConfigDir = dir;
    }
    if (reason === 'adopt') ds.adoptedFrom = 'pane';
    if (reason === 'bot-env') bot.env = { CODEX_HOME: '/other' };
    if (reason === 'auth-sync') bot.codexAuthSync = 'isolated';
    if (reason === 'wrapper') {
      ds.session.wrapperCli = 'my-codex-wrapper';
      bot.wrapperCli = 'my-codex-wrapper';
    }
    if (reason === 'instance-id') binding.instanceId = 'inst-1';
    if (reason === 'append') bot.customModelsOnly = false;
    const picker = await sessionModelPickerData(ds);
    expect(picker.customModelsOnly).toBe(false);
    expect(picker.models).not.toContain('gateway/one');
    expect(detectModelsMock).not.toHaveBeenCalled();
  },
);
