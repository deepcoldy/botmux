import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as catalogue from '../src/services/model-catalog.js';
import { buildSessionModelPickerCard, defaultModelPickerData, sessionModelChoices, sessionModelPickerData, showDefaultModelPicker } from '../src/im/lark/session-model-picker.js';
import { deferred } from './helpers/feedback-deferred.js';

const detectModelsMock = vi.fn();
const staticModelChoicesMock = vi.fn();
const readTraexModelLoadsMock = vi.fn();

vi.mock('../src/services/traex-model-load.js', () => ({
  readTraexModelLoads: (...args: any[]) => readTraexModelLoadsMock(...args),
}));

const app = 'session-model-catalogue-test';
let bot: any;

beforeEach(() => {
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

it('discards both obsolete replies when the retry also overlaps a runtime change', async () => {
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

  const result = await defaultModelPickerData(app);
  expect(result.models).toEqual(['configured-2', 'configured-model', 'static-model']);
  expect(result.load).toEqual({ loads: null, checkedAt: null });
});

it('共享上下文判定数据根已重定向时，会话选择器不调用 live 目录', async () => {
  bot.sandbox = 'oncall';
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
