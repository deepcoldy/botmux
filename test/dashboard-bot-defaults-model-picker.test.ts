import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import {
  fetchDetectedModels,
  mergeModelCandidates,
  modelCatalogBotIdForSelection,
  modelSuggestionsForOption,
  type BotDefaultsRow,
  type CliOptionsState,
} from '../src/dashboard/web/bot-defaults.js';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';
import { BotOnboardingDialog, openBotOnboarding } from '../src/dashboard/web/bot-onboarding.js';
import { ModelPickerField } from '../src/dashboard/web/field-controls.js';
import { CodexProfilePicker } from '../src/dashboard/web/codex-profile-picker.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const onboarding = readFileSync(new URL('../src/dashboard/web/bot-onboarding.tsx', import.meta.url), 'utf8');

const cliState: CliOptionsState = {
  options: [],
  ttadkModelDefault: 'glm-5.1',
  ttadkModelSuggestions: ['ttadk-a', 'ttadk-b'],
};

describe('model catalog probe context for unsaved CLI switches', () => {
  it('uses the host catalog when the draft CLI no longer matches the saved Bot', () => {
    expect(modelCatalogBotIdForSelection('oh-my-pi', 'traex', 'cli_saved_traex')).toBeUndefined();
  });

  it('keeps the Bot-specific catalog for its persisted CLI selection', () => {
    expect(modelCatalogBotIdForSelection('oh-my-pi', 'oh-my-pi', 'cli_saved_omp')).toBe('cli_saved_omp');
  });
});

describe('bot-onboarding 的 import 边界', () => {
  // 源码结构护栏(K1)：onboarding 被 app.tsx 静态引入，若它从 bot-defaults-page 取控件，
  // 整页（8k 行）会被打进首屏 chunk，路由级懒加载失效——这是 import 依赖方向，只能读源码。
  // 来历：#1850 把 ModelPickerField 挪进 field-controls 正是为了切断这条边。
  it('does not statically import the lazily loaded bot-defaults-page', () => {
    expect(onboarding).not.toMatch(/from\s+['"]\.\/bot-defaults-page(?:\.js)?['"]/);
  });
});

describe('BotAgentSection runtime catalog hydration', () => {
  it('clears the previous runtime catalog while the replacement runtime is still loading', async () => {
    const previousFetch = globalThis.fetch;
    let resolveReplacement!: (response: any) => void;
    let modelRequests = 0;
    (globalThis as any).fetch = vi.fn(async (url: string) => {
      if (!String(url).includes('/api/cli-options/models')) throw new Error(`unexpected request: ${url}`);
      modelRequests += 1;
      if (modelRequests === 1) {
        return { ok: true, status: 200, json: async () => ({ models: ['old-live'], source: 'live' }) } as any;
      }
      return new Promise(resolve => { resolveReplacement = resolve; });
    });

    const cliOptions: CliOptionsState = {
      options: [{ id: 'codex', label: 'Codex', modelChoices: ['static-model'] }],
      ttadkModelDefault: '',
      ttadkModelSuggestions: [],
    };
    const bot = (executable: string) => ({
      larkAppId: 'cli_runtime_catalog',
      cliId: 'codex',
      agentSelectionKey: 'codex',
      model: '',
      cliRuntime: { id: executable, displayName: executable, executable, source: 'configured' as const },
      cliPathOverride: executable,
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: bot('/opt/old-codex'),
          sessionFallback: 'codex',
          cliState: cliOptions,
          patchBot: () => undefined,
        }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(renderer.root.findByProps({ dataInput: 'agentModel' }).props.options).toEqual(['old-live']);

      act(() => {
        renderer.update(React.createElement(BotAgentSection, {
          bot: bot('/opt/new-codex'),
          sessionFallback: 'codex',
          cliState: cliOptions,
          patchBot: () => undefined,
        }));
      });
      expect(modelRequests).toBe(2);
      expect(renderer.root.findByProps({ dataInput: 'agentModel' }).props.options).toEqual(['static-model']);

      await act(async () => {
        resolveReplacement({ ok: true, status: 200, json: async () => ({ models: ['new-live'], source: 'live' }) });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(renderer.root.findByProps({ dataInput: 'agentModel' }).props.options).toEqual(['new-live']);
    } finally {
      if (renderer) act(() => renderer.unmount());
      (globalThis as any).fetch = previousFetch;
    }
  });
});

describe('BotAgentSection Codex reasoning levels from the live catalogue', () => {
  const SIX = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const FUTURE = 'gpt-6.3-sol'; // a model released after the static table

  async function renderWithCatalog(bot: Record<string, unknown>) {
    const previousFetch = globalThis.fetch;
    let answer!: (body: unknown, status?: number) => void;
    (globalThis as any).fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/api/cli-options/models')) {
        return new Promise(resolve => {
          answer = (body, status = 200) => resolve({ ok: status === 200, status, json: async () => body });
        });
      }
      if (String(url).includes('/api/cli-options/availability')) {
        return { ok: true, status: 200, json: async () => ({ status: 'unknown' }) };
      }
      throw new Error(`unexpected request: ${url}`);
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_codex_catalog_effort', cliId: 'codex', agentSelectionKey: 'codex', ...bot } as BotDefaultsRow,
        sessionFallback: 'codex',
        cliState: { options: [
          { id: 'codex', label: 'Codex', modelChoices: [FUTURE] },
          { id: 'codex-app', label: 'Codex App', modelChoices: [FUTURE] },
        ], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: () => undefined,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const effort = () => renderer.root.findByProps({ dataInput: 'agentReasoningEffort' }).props as {
      value: string; options: Array<{ value: string }>;
    };
    return {
      effort,
      levels: () => effort().options.map(option => option.value).filter(Boolean),
      answer: async (body: unknown, status?: number) => {
        await act(async () => { answer(body, status); await Promise.resolve(); await Promise.resolve(); });
      },
      pickModel: (next: string) => act(() => renderer.root.findByProps({ id: 'bd-menu-agentModel' }).props.onChange(next)),
      pickProfile: (next: string) => act(() => renderer.root.findByType(CodexProfilePicker).props.onChange(next)),
      pickCli: (next: string) => act(() => renderer.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(next)),
      pickCustomRuntime: () => act(() => renderer.root.findByProps({ 'data-action': 'runtime-custom' }).props.onClick()),
      done: () => { act(() => renderer.unmount()); (globalThis as any).fetch = previousFetch; },
    };
  }

  it('restores a catalogue-only effort when a model reset is undone before saving', async () => {
    const view = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'ultra' });
    try {
      await view.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX } });
      view.pickModel('');
      expect(view.effort().value).toBe('');
      view.pickModel(FUTURE);
      expect(view.effort().value).toBe('ultra');
    } finally { view.done(); }
  });

  it('keeps a saved catalogue-only level while the catalogue loads, then offers it', async () => {
    const view = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      expect(view.effort().value).toBe('max');
      await view.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX } });
      expect(view.levels()).toEqual(SIX);
      expect(view.effort().value).toBe('max');
    } finally { view.done(); }
  });

  it.each([
    ['the catalogue has no word on the model', { models: [FUTURE], source: 'live' }, 200],
    ['the probe fell back to static choices', { models: [FUTURE], source: 'static' }, 200],
    ['the probe failed', { error: 'boom' }, 500],
  ])('keeps the saved pair selectable when %s, and clears it for another model', async (_case, body, status) => {
    const view = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      await view.answer(body, status);
      expect(view.levels()).toEqual(SIX.slice(0, 5));
      expect(view.effort().value).toBe('max');
      view.pickModel('gpt-6.4-sol');
      expect(view.levels()).toEqual(SIX.slice(0, 4));
      expect(view.effort().value).toBe('');
    } finally { view.done(); }
  });

  it('waits for the catalogue before judging a level on a model picked while it loads', async () => {
    const view = await renderWithCatalog({ model: 'gpt-6.1-sol', reasoningEffort: 'max' });
    try {
      view.pickModel(FUTURE);
      expect(view.effort().value).toBe('max');
      await view.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX } });
      expect(view.levels()).toEqual(SIX);
      expect(view.effort().value).toBe('max');
    } finally { view.done(); }
  });

  it('stops keeping the saved pair once a profile, runtime or another CLI picks a different catalogue', async () => {
    const profiled = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      await profiled.answer({ models: [FUTURE], source: 'live' });
      expect(profiled.effort().value).toBe('max');
      profiled.pickProfile('work');
      expect(profiled.levels()).toEqual(SIX.slice(0, 4));
      expect(profiled.effort().value).toBe('');
    } finally { profiled.done(); }
    const runtimeEdited = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      await runtimeEdited.answer({ models: [FUTURE], source: 'live' });
      runtimeEdited.pickCustomRuntime();
      expect(runtimeEdited.levels()).toEqual(SIX.slice(0, 4));
      expect(runtimeEdited.effort().value).toBe('');
    } finally { runtimeEdited.done(); }
    const switched = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      await switched.answer({ models: [FUTURE], source: 'live' });
      switched.pickCli('codex-app');
      await switched.answer({ models: [FUTURE], source: 'live' });
      expect(switched.levels()).toEqual(SIX.slice(0, 4));
      expect(switched.effort().value).toBe('');
    } finally { switched.done(); }
  });

  it('clears a saved level the live catalogue answers against', async () => {
    const view = await renderWithCatalog({ model: FUTURE, reasoningEffort: 'max' });
    try {
      await view.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX.slice(0, 4) } });
      expect(view.levels()).toEqual(SIX.slice(0, 4));
      expect(view.effort().value).toBe('');
    } finally { view.done(); }
  });

  it('matches the catalogue slug case-insensitively and ignores it under a Codex profile', async () => {
    const plain = await renderWithCatalog({ model: 'GPT-6.3-Sol' });
    try {
      await plain.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX } });
      expect(plain.levels()).toEqual(SIX);
    } finally { plain.done(); }
    const profiled = await renderWithCatalog({ model: FUTURE, codexProfile: 'work' });
    try {
      await profiled.answer({ models: [FUTURE], source: 'live', reasoningEffortsByModel: { [FUTURE]: SIX } });
      expect(profiled.levels()).toEqual(SIX.slice(0, 4));
    } finally { profiled.done(); }
  });
});

const FOLLOW_CLI_DEFAULT = '跟随 CLI 默认';
const PINNED_MODEL = 'gpt-6.1-sol';
const LIVE_MODELS = [PINNED_MODEL, 'gpt-6-astra'];

type MenuOption = { value: string; label: unknown };

describe('BotAgentSection 主模型选择器', () => {
  const appId = 'cli_model_default_reset';
  const originalFetch = globalThis.fetch;
  let dir: string | undefined;
  let configPath: string;
  let server: IpcServerHandle | undefined;
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const agentSaveBodies: Array<Record<string, unknown>> = [];

  afterEach(async () => {
    if (renderer) act(() => renderer!.unmount());
    renderer = undefined;
    if (server) await server.close();
    server = undefined;
    setLarkAppId('');
    __testOnly_resetBotRegistry();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    agentSaveBodies.length = 0;
  });

  function stored(): Record<string, unknown> {
    return JSON.parse(readFileSync(configPath, 'utf8'))[0];
  }

  async function renderStored(extraBot: Record<string, unknown> = {}): Promise<void> {
    if (renderer) act(() => renderer!.unmount());
    const bot = loadBotConfigs()[0]!;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { ...bot, agentSelectionKey: bot.cliId, ...extraBot } as BotDefaultsRow,
        sessionFallback: bot.cliId!,
        cliState: {
          options: [{ id: bot.cliId!, label: bot.cliId!, modelChoices: ['static-model'] }],
          ttadkModelDefault: '',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
  }

  function modelMenu() {
    return renderer!.root.findByProps({ id: 'bd-menu-agentModel' });
  }

  it.each([
    { cliId: 'codex', serviceTier: 'priority', effort: 'high', savedTier: undefined, savedEffort: 'high' },
    { cliId: 'codex-app', serviceTier: 'ultrafast', effort: 'high', savedTier: undefined, savedEffort: 'high' },
    { cliId: 'codex', serviceTier: 'default', effort: 'high', savedTier: 'default', savedEffort: 'high' },
    { cliId: 'traex', serviceTier: undefined, effort: 'xhigh', savedTier: undefined, savedEffort: undefined },
    { cliId: 'traex', serviceTier: undefined, effort: 'high', savedTier: undefined, savedEffort: 'high' },
  ])('$cliId 重选「跟随 CLI 默认」并保存，仅清除模型专属设置 ($serviceTier / $effort)', async ({
    cliId, serviceTier, effort, savedTier, savedEffort,
  }) => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture', cliId, model: PINNED_MODEL, serviceTier, reasoningEffort: effort },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    // 模型探测留在本地；保存走组件真实发出的请求体，交给真实 IPC 写入处理落盘。
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: LIVE_MODELS, source: 'live' }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'unknown' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored();

    const pinnedMenu = modelMenu();
    expect(pinnedMenu.props.label).toBe(PINNED_MODEL);
    expect(pinnedMenu.props.options[0]).toEqual({ value: '', label: FOLLOW_CLI_DEFAULT });
    expect(pinnedMenu.props.options.map((option: MenuOption) => option.value).slice(1, 3)).toEqual(LIVE_MODELS);

    expect(loadBotConfigs()[0]!.reasoningEffort).toBe(effort);
    act(() => pinnedMenu.props.onChange(''));
    expect(modelMenu().props.label).toBe(FOLLOW_CLI_DEFAULT);

    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect(agentSaveBodies[0]).toMatchObject({ cliId, model: '' });
    expect(stored()).not.toHaveProperty('model');
    expect(stored().serviceTier).toBe(savedTier);
    expect(stored().reasoningEffort).toBe(savedEffort);
    expect(loadBotConfigs()[0]!.model).toBeUndefined();

    await renderStored();
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('');
    expect(modelMenu().props.label).toBe(FOLLOW_CLI_DEFAULT);
  });

  it('custom launcher 原本跟随 CLI 默认时，无编辑保存保留思考强度', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    const launcher = join(dir, 'codex-launcher');
    writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      {
        larkAppId: appId,
        larkAppSecret: 'fixture',
        cliId: 'codex',
        wrapperCli: JSON.stringify(launcher),
        model: '',
        reasoningEffort: 'high',
      },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: [], source: 'live', capabilityStatus: 'confirmed' }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'unknown' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored({ localLauncherConfigSupported: true });

    const displayedEffort = renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value;
    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect({
      displayedEffort,
      requestedEffort: agentSaveBodies[0]!.reasoningEffort,
      storedEffort: stored().reasoningEffort,
    }).toEqual({ displayedEffort: 'high', requestedEffort: 'high', storedEffort: 'high' });
  });

  it('默认模型经固定模型往返后，保存清除本次新增的模型专属强度', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex', model: '', reasoningEffort: 'high' },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({
          models: LIVE_MODELS,
          source: 'live',
          reasoningEffortsByModel: { [PINNED_MODEL]: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'unknown' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored();

    const effortField = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' });
    act(() => modelMenu().props.onChange(PINNED_MODEL));
    act(() => effortField().props.onChange('ultra'));
    expect(effortField().props.value).toBe('ultra');
    act(() => modelMenu().props.onChange(''));
    const displayedEffort = effortField().props.value;

    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    let saveStatus = 0;
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      saveStatus = (await completed).status;
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect({
      displayedEffort,
      requestedEffort: agentSaveBodies[0]!.reasoningEffort,
      saveStatus,
      storedEffort: stored().reasoningEffort,
    }).toEqual({ displayedEffort: '', requestedEffort: '', saveStatus: 200, storedEffort: undefined });
  });

  it('自定义启动器从固定模型切回 CLI 默认并编辑命令时，保留未修改的已存 common 思考强度', async () => {
    // Sync 回归（#4518 × #4092 语义交界）：固定模型 old-model + 已存 high，
    // 用户切到「跟随 CLI 默认」(model='') 并编辑自定义启动命令，effort 未改动；
    // 新启动器目录未确认时自定义启动器 options 为空，#4092 的 effective 清空
    // 不得把这个已保存且服务端 keep-rule 会保留的 common 档位当成不支持证据。
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    const oldLauncher = join(dir, 'old-codex-launcher');
    const newLauncher = join(dir, 'new-codex-launcher');
    writeFileSync(oldLauncher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(newLauncher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      {
        larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex',
        wrapperCli: JSON.stringify(oldLauncher),
        model: PINNED_MODEL, reasoningEffort: 'high',
      },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: [], source: 'static', capabilityStatus: 'unconfirmed' }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'available' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored({ localLauncherConfigSupported: true });

    expect(modelMenu().props.label).toBe(PINNED_MODEL);
    const effortField = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' });
    expect(effortField().props.value).toBe('high');

    act(() => {
      renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.onChange({
        currentTarget: { value: `"${newLauncher}"` },
      });
    });
    act(() => modelMenu().props.onChange(''));
    const displayedEffort = effortField().props.value;
    expect(modelMenu().props.label).toBe(FOLLOW_CLI_DEFAULT);

    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    let saveStatus = 0;
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      saveStatus = (await completed).status;
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect(agentSaveBodies[0]!.wrapperCli).toContain('new-codex-launcher');
    expect({
      displayedEffort,
      requestedModel: agentSaveBodies[0]!.model,
      requestedEffort: agentSaveBodies[0]!.reasoningEffort,
      saveStatus,
      storedEffort: stored().reasoningEffort,
      storedModel: stored().model,
      storedWrapper: String(stored().wrapperCli),
    }).toEqual({
      displayedEffort: 'high',
      requestedModel: '',
      requestedEffort: 'high',
      saveStatus: 200,
      storedEffort: 'high',
      storedModel: undefined,
      storedWrapper: expect.stringContaining('new-codex-launcher'),
    });
  });

  it('非 Codex 自定义启动器不套用 Codex common 四档保留（TraeX xhigh 回到默认时走清空）', async () => {
    // R7 边界：R6 的保留条件曾只看 customLauncherMode + Codex common 集合，
    // 导致 TraeX 自定义启动器的已存 xhigh 被误保留并被服务端以 400 拒绝。
    // 保留必须限定当前选择是 Codex（与服务端 isCustomCodexLauncher 同义）。
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    const launcher = join(dir, 'traex-launcher');
    writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      {
        larkAppId: appId, larkAppSecret: 'fixture', cliId: 'traex',
        wrapperCli: JSON.stringify(launcher),
        model: PINNED_MODEL, reasoningEffort: 'xhigh',
      },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: [], source: 'static', capabilityStatus: 'unconfirmed' }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'available' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored({ localLauncherConfigSupported: true });

    const effortField = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' });
    expect(effortField().props.value).toBe('xhigh');
    act(() => modelMenu().props.onChange(''));
    const displayedEffort = effortField().props.value;

    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    let saveStatus = 0;
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      saveStatus = (await completed).status;
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect({
      displayedEffort,
      requestedEffort: agentSaveBodies[0]!.reasoningEffort,
      saveStatus,
      storedEffort: stored().reasoningEffort,
    }).toEqual({ displayedEffort: '', requestedEffort: '', saveStatus: 200, storedEffort: undefined });
  });

  it('首次添加自定义 Codex 启动器时不保留已存 high（服务端 hadCustomCodexLauncher=false）', async () => {
    // R7 边界：从裸 Codex（无 wrapper）首次进入自定义启动器编辑态并切默认模型，
    // 保存前的 Bot 还不是自定义 Codex 启动器，服务端 keep 前提不成立；此时应按
    // #4092 清空未确认的 effort，新启动器才能通过未确认目录闸门保存。
    dir = mkdtempSync(join(tmpdir(), 'dashboard-model-default-'));
    configPath = join(dir, 'bots.json');
    const newLauncher = join(dir, 'new-codex-launcher');
    writeFileSync(newLauncher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex', model: PINNED_MODEL, reasoningEffort: 'high' },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url, init) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        agentSaveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: [], source: 'static', capabilityStatus: 'unconfirmed' }));
      }
      if (path.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'available' }));
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch);
    await renderStored({ localLauncherConfigSupported: true });

    act(() => renderer!.root.findByProps({ id: 'bd-menu-agentCliId' }).props.onChange('custom-local-cli'));
    act(() => {
      renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.onChange({
        currentTarget: { value: `"${newLauncher}"` },
      });
    });
    act(() => modelMenu().props.onChange(''));
    const effortField = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' });
    const displayedEffort = effortField().props.value;

    const completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    let saveStatus = 0;
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      saveStatus = (await completed).status;
    });
    expect(agentSaveBodies).toHaveLength(1);
    expect(agentSaveBodies[0]!.wrapperCli).toContain('new-codex-launcher');
    expect({
      displayedEffort,
      requestedEffort: agentSaveBodies[0]!.reasoningEffort,
      saveStatus,
      storedEffort: stored().reasoningEffort,
      storedWrapper: String(stored().wrapperCli),
    }).toEqual({
      displayedEffort: '',
      requestedEffort: '',
      saveStatus: 200,
      storedEffort: undefined,
      storedWrapper: expect.stringContaining('new-codex-launcher'),
    });
  });
});

describe('BotOnboardingDialog 模型选择器', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('选过具体模型后能选回「跟随 CLI 默认」，创建请求不再带 model', async () => {
    const startBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/bot-onboarding/start' && init?.method === 'POST') {
        startBodies.push(JSON.parse(String(init.body)));
        // 终态 job：表单提交到此为止，不进入轮询。
        return new Response(JSON.stringify({ job: { id: 'job_model_default', status: 'failed', message: 'stop' } }));
      }
      if (url.startsWith('/api/cli-options/models?')) {
        return new Response(JSON.stringify({ models: LIVE_MODELS, source: 'live' }));
      }
      if (url.startsWith('/api/cli-options/availability?')) {
        return new Response(JSON.stringify({ status: 'available' }));
      }
      if (url === '/api/cli-options') {
        return new Response(JSON.stringify({
          options: [{ id: 'codex', label: 'Codex', modelChoices: [PINNED_MODEL] }],
          ttadkModelSuggestions: [],
        }));
      }
      throw new Error(`unexpected request: ${url}`);
    }));

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const modelMenu = () => renderer.root.findByProps({ id: 'bd-menu-ob-model' });
      expect(modelMenu().props.label).toBe(FOLLOW_CLI_DEFAULT);

      await act(async () => {
        modelMenu().props.onChange(PINNED_MODEL);
      });
      expect(modelMenu().props.label).toBe(PINNED_MODEL);
      expect(modelMenu().props.options[0]).toEqual({ value: '', label: FOLLOW_CLI_DEFAULT });

      await act(async () => {
        modelMenu().props.onChange('');
      });
      expect(renderer.root.findByType(ModelPickerField).props.value).toBe('');
      expect(modelMenu().props.label).toBe(FOLLOW_CLI_DEFAULT);

      await act(async () => {
        renderer.root.findByProps({ id: 'onboarding-form' }).props.onSubmit({ preventDefault() {} });
        await Promise.resolve();
      });
      expect(startBodies).toHaveLength(1);
      expect(startBodies[0]).toMatchObject({ cliId: 'codex' });
      expect(startBodies[0]).not.toHaveProperty('model');
    } finally {
      if (renderer) act(() => renderer.unmount());
    }
  });
});

describe('TTADK Dashboard model pickers', () => {
  const codex = { id: 'ttadk-x-codex', label: 'TTADK × Codex', gateway: 'ttadk', acceptsModel: true } as const;
  const coco = { id: 'ttadk-x-coco', label: 'TTADK × CoCo', gateway: 'ttadk', acceptsModel: false } as const;
  const nativeClaude = { id: 'claude-code', label: 'Claude', modelChoices: ['sonnet'] } as const;
  const ttadkClaude = { id: 'ttadk-x-claude', label: 'TTADK × Claude', gateway: 'ttadk', acceptsModel: true } as const;
  const catalog = { ...cliState, options: [codex, coco] };
  const switchCatalog = { ...cliState, options: [nativeClaude, codex, ttadkClaude] };
  const liveModels = ['gateway/live-model'];
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  let modelRequests: string[];

  afterEach(() => {
    if (renderer) act(() => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  function stubCatalog() {
    modelRequests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') return Response.json(catalog);
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        modelRequests.push(url);
        return Response.json({ models: liveModels, source: 'live' });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
  }

  function stubSwitchDefaults() {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') return Response.json(switchCatalog);
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        const key = new URL(url, 'https://probe.invalid').searchParams.get('key');
        const defaultModel = key === codex.id ? 'codex/default' : key === ttadkClaude.id ? 'claude/default' : undefined;
        return Response.json({
          models: [defaultModel ?? 'sonnet'], source: 'live', ...(defaultModel ? { defaultModel } : {}),
        });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
  }

  function modelMenuValues(id: string) {
    return (renderer!.root.findByProps({ id }).props.options as MenuOption[]).map(option => option.value);
  }

  it('BotAgentSection offers live Codex models and skips discovery for CoCo', async () => {
    stubCatalog();
    const appId = 'ttadk_dashboard_models';
    const section = React.createElement(BotAgentSection, {
      bot: { larkAppId: appId, cliId: 'codex', wrapperCli: 'ttadk codex', agentSelectionKey: codex.id, model: '' },
      sessionFallback: 'codex',
      cliState: catalog,
      patchBot: () => undefined,
    });
    await act(async () => {
      renderer = TestRenderer.create(section);
    });
    expect(modelRequests).toEqual([`/api/cli-options/models?key=ttadk-x-codex&bot=${appId}`]);
    expect(modelMenuValues('bd-menu-agentModel')).toContain(liveModels[0]);
    expect(modelMenuValues('bd-menu-agentModel')).not.toContain(cliState.ttadkModelSuggestions[0]);

    await act(async () => renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(coco.id));
    expect(modelRequests).toHaveLength(1);
    expect(renderer!.root.findByType(ModelPickerField).props.disabled).toBe(true);
  });

  it('BotAgentSection upgrades auto-filled static TTADK default to live defaultModel without altering saved choices', async () => {
    const claude = { id: 'claude-code', label: 'Claude', modelChoices: ['sonnet'] } as const;
    const withClaude = { ...cliState, options: [claude, codex, coco] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return Response.json({ models: ['gateway-default', 'gateway-alt'], defaultModel: 'gateway-default', source: 'live' });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'ttadk_auto_default', cliId: 'claude-code', agentSelectionKey: claude.id, model: '' },
        sessionFallback: 'claude-code',
        cliState: withClaude,
        patchBot: () => undefined,
      }));
    });
    await act(async () => {
      renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(codex.id);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('gateway-default');

    // Switching away clears the auto-filled live default back to empty.
    await act(async () => {
      renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(claude.id);
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('');
  });

  it('BotAgentSection transfers an auto live default to the next TTADK tool', async () => {
    stubSwitchDefaults();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'ttadk_switch_default', cliId: 'claude-code', agentSelectionKey: nativeClaude.id, model: '' },
        sessionFallback: nativeClaude.id,
        cliState: switchCatalog,
        patchBot: () => undefined,
      }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(codex.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('codex/default');

    await act(async () => {
      renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(ttadkClaude.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('claude/default');
  });

  it('BotAgentSection keeps a saved TTADK model when the live default arrives', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return Response.json({ models: ['gateway-default'], defaultModel: 'gateway-default', source: 'live' });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'ttadk_saved_model', cliId: 'codex', agentSelectionKey: codex.id, model: 'saved-model' },
        sessionFallback: 'codex',
        cliState: catalog,
        patchBot: () => undefined,
      }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('saved-model');
  });

  it('BotAgentSection never overwrites a manually chosen placeholder-shaped value with the live default', async () => {
    const claude = { id: 'claude-code', label: 'Claude', modelChoices: ['sonnet'] } as const;
    const withClaude = { ...cliState, options: [claude, codex] };
    let resolveModels!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return new Promise<Response>(resolve => { resolveModels = resolve; });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'ttadk_manual_model', cliId: 'claude-code', agentSelectionKey: claude.id, model: '' },
        sessionFallback: 'claude-code',
        cliState: withClaude,
        patchBot: () => undefined,
      }));
    });
    await act(async () => {
      renderer!.root.findByProps({ dataInput: 'agentCliId' }).props.onChange(codex.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe(cliState.ttadkModelDefault);
    // User explicitly picks/types the very same static placeholder string after
    // the auto-fill; the late live response must not replace an explicit edit.
    await act(async () => {
      renderer!.root.findByType(ModelPickerField).props.onChange(cliState.ttadkModelDefault);
    });
    await act(async () => {
      resolveModels(Response.json({ models: ['gateway-default'], defaultModel: 'gateway-default', source: 'live' }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe(cliState.ttadkModelDefault);
  });

  it('BotOnboardingDialog keeps a manually reselected placeholder-shaped model when the live default arrives', async () => {
    let resolveModels!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') return Response.json(catalog);
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return new Promise<Response>(resolve => { resolveModels = resolve; });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(codex.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      renderer!.root.findByType(ModelPickerField).props.onChange(cliState.ttadkModelDefault);
    });
    await act(async () => {
      resolveModels(Response.json({ models: ['gateway-default'], defaultModel: 'gateway-default', source: 'live' }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe(cliState.ttadkModelDefault);
  });

  it('BotOnboardingDialog clears an auto live default when switching to a native CLI', async () => {
    stubSwitchDefaults();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(codex.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('codex/default');

    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(nativeClaude.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('');
  });

  it('BotOnboardingDialog transfers an auto live default between TTADK tools', async () => {
    stubSwitchDefaults();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(codex.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('codex/default');

    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(ttadkClaude.id);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('claude/default');
  });

  it('BotOnboardingDialog offers live Codex models and hides the picker for CoCo', async () => {
    stubCatalog();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
    });
    const chooseCli = (key: string) => renderer!.root.findByProps({ id: 'ob-cli' }).props.onChange(key);
    await act(async () => chooseCli(codex.id));
    expect(modelRequests.filter(url => url.includes('ttadk-x-'))).toEqual([
      '/api/cli-options/models?key=ttadk-x-codex',
    ]);
    expect(modelMenuValues('bd-menu-ob-model')).toContain(liveModels[0]);
    expect(modelMenuValues('bd-menu-ob-model')).not.toContain(cliState.ttadkModelSuggestions[0]);

    await act(async () => chooseCli(coco.id));
    expect(modelRequests.some(url => url.includes('ttadk-x-coco'))).toBe(false);
    expect(renderer!.root.findAllByType(ModelPickerField)).toHaveLength(0);
  });
  it('BotOnboardingDialog upgrades auto-filled static TTADK default to live defaultModel', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') return Response.json(catalog);
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return Response.json({ models: ['gateway-default', 'gateway-alt'], defaultModel: 'gateway-default', source: 'live' });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer!.root.findByType(ModelPickerField).props.value).toBe('gateway-default');
  });

  it('BotOnboardingDialog does not treat a cloned saved placeholder as an auto default', async () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    let resolveModels!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') return Response.json(catalog);
      if (url.startsWith('/api/cli-options/availability?')) return Response.json({ status: 'available' });
      if (url.startsWith('/api/cli-options/models?')) {
        return new Promise<Response>(resolve => { resolveModels = resolve; });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    try {
      await act(async () => {
        await openBotOnboarding('cli_source', { cliId: codex.id, model: cliState.ttadkModelDefault });
        renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(renderer!.root.findByType(ModelPickerField).props.value).toBe(cliState.ttadkModelDefault);
      await act(async () => {
        resolveModels(Response.json({ models: ['gateway-default'], defaultModel: 'gateway-default', source: 'live' }));
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(renderer!.root.findByType(ModelPickerField).props.value).toBe(cliState.ttadkModelDefault);
    } finally {
      if (renderer) act(() => renderer!.unmount());
      renderer = undefined;
      await openBotOnboarding();
    }
  });
});

describe('mergeModelCandidates', () => {
  it('detected 非空时使用 runtime 权威目录', () => {
    expect(mergeModelCandidates(['a', 'b'], ['b', 'c', 'd'])).toEqual(['b', 'c', 'd']);
  });

  it('去重保序', () => {
    expect(mergeModelCandidates(['a', 'a', 'b'], ['b', 'b', 'c'])).toEqual(['b', 'c']);
  });

  it('detected 为 null/undefined 时回退 static', () => {
    expect(mergeModelCandidates(['a', 'b'], null)).toEqual(['a', 'b']);
    expect(mergeModelCandidates(['a', 'b'], undefined)).toEqual(['a', 'b']);
  });

  it('detected 为空数组时回退 static（探测无结果，静态候选仍可用）', () => {
    expect(mergeModelCandidates(['a', 'b'], [])).toEqual(['a', 'b']);
  });
});

describe('modelSuggestionsForOption', () => {
  it('非 ttadk 返回 modelChoices', () => {
    expect(
      modelSuggestionsForOption({ id: 'codex', label: 'Codex', modelChoices: ['m1', 'm2'] }, cliState),
    ).toEqual(['m1', 'm2']);
  });

  it('非 ttadk 无 modelChoices 返回 []', () => {
    expect(modelSuggestionsForOption({ id: 'codex', label: 'Codex' }, cliState)).toEqual([]);
  });

  it('ttadk 网关项行为不变：返回 ttadkModelSuggestions', () => {
    expect(
      modelSuggestionsForOption({ id: 'ttadk', label: 'ttadk', gateway: 'ttadk' }, cliState),
    ).toEqual(['ttadk-a', 'ttadk-b']);
  });

  it('ttadk CoCo（acceptsModel=false）不返回 ttadk 建议，改走 modelChoices', () => {
    expect(
      modelSuggestionsForOption(
        { id: 'ttadk', label: 'ttadk', gateway: 'ttadk', acceptsModel: false, modelChoices: ['coco-only'] },
        cliState,
      ),
    ).toEqual(['coco-only']);
  });
});

describe('fetchDetectedModels (fail-soft)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('200 返回 models 与 source', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: ['a', 'b'], source: 'live', detectedAt: 123,
        reasoningEffortsByModel: { a: ['low', 'ultra'] },
      }),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    expect(await fetchDetectedModels('codex', 'cli_mkk')).toEqual({
      models: ['a', 'b'], source: 'live', reasoningEffortsByModel: { a: ['low', 'ultra'] },
    });
    expect(fetchSpy).toHaveBeenCalledWith('/api/cli-options/models?key=codex&bot=cli_mkk');
  });

  it('携带 Bot ID 让服务端按该 Bot 的 runtime/env 探测', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: ['a'], source: 'static' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchDetectedModels('codex', 'cli_runtime_bot');
    expect(fetchMock).toHaveBeenCalledWith('/api/cli-options/models?key=codex&bot=cli_runtime_bot');
  });

  it('200 可选返回模型能力目录，并过滤形状异常的条目', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: ['gpt-6-astra'],
        source: 'live',
        detectedAt: 123,
        modelCapabilities: [
          { slug: 'gpt-6-astra', serviceTiers: ['priority', 1] },
          { slug: 2, serviceTiers: ['priority'] },
          'bad',
        ],
      }),
    })));
    expect(await fetchDetectedModels('codex')).toEqual({
      models: ['gpt-6-astra'],
      source: 'live',
      modelCapabilities: [{ slug: 'gpt-6-astra', serviceTiers: ['priority'] }],
    });
  });

  it('过滤非字符串项；source 非 live 归为 static', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: ['a', 1, null], source: 'weird' }),
    })));
    expect(await fetchDetectedModels('codex')).toEqual({ models: ['a'], source: 'static' });
  });

  it('400/非 200 返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, error: 'unknown_selection_key' }),
    })));
    expect(await fetchDetectedModels('nope')).toBeNull();
  });

  it('models 非数组返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: 'a,b' }),
    })));
    expect(await fetchDetectedModels('codex')).toBeNull();
  });

  it('fetch 抛错返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    expect(await fetchDetectedModels('codex')).toBeNull();
  });
});

describe('BotAgentSection qoderPermissionMode dirty flag resets after save', () => {
  const appId = 'cli_qoder_dirty_reset';
  const originalFetch = globalThis.fetch;
  let dir: string | undefined;
  let configPath: string;
  let server: IpcServerHandle | undefined;
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const saveBodies: Array<Record<string, unknown>> = [];

  afterEach(async () => {
    if (renderer) act(() => renderer!.unmount());
    renderer = undefined;
    if (server) await server.close();
    server = undefined;
    setLarkAppId('');
    __testOnly_resetBotRegistry();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    saveBodies.length = 0;
  });

  it('a second unrelated save omits qoderPermissionMode after the first successful save', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-qoder-dirty-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'qodercli' },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        saveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      }
      if (path.startsWith('/api/cli-options/models')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (path.startsWith('/api/cli-options/availability')) {
        return new Response(JSON.stringify({ status: 'unknown' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch);

    const bot = loadBotConfigs()[0]!;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { ...bot, agentSelectionKey: bot.cliId } as BotDefaultsRow,
        sessionFallback: bot.cliId!,
        cliState: {
          options: [{ id: 'qodercli', label: 'qodercli', modelChoices: [] }],
          ttadkModelDefault: '',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });

    const qoderMenu = () => renderer!.root.findByProps({ id: 'bd-menu-agentQoderPermissionMode' });
    act(() => qoderMenu().props.onChange('acceptEdits'));

    let completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]).toMatchObject({ qoderPermissionMode: 'acceptEdits' });

    // A second save with no further edit must not re-send the mode: the dirty
    // flag was cleared on the first successful response.
    completed = new Promise(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(saveBodies).toHaveLength(2);
    expect(Object.prototype.hasOwnProperty.call(saveBodies[1], 'qoderPermissionMode')).toBe(false);
  });

  it('keeps the Qoder draft dirty and re-sends it when an older daemon omits the field from the response', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-qoder-old-daemon-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'qodercli' },
    ]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
    vi.stubGlobal('fetch', (async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
        saveBodies.push(JSON.parse(String(init.body)));
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        // Simulate an older daemon that accepts the PUT but never returns the
        // qoderPermissionMode field.
        const json = await response.json();
        delete json.qoderPermissionMode;
        const stripped = new Response(JSON.stringify(json), {
          status: response.status,
          headers: { 'content-type': 'application/json' },
        });
        finishSave?.({ status: stripped.status, body: json });
        return stripped;
      }
      if (path.startsWith('/api/cli-options/models')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (path.startsWith('/api/cli-options/availability')) {
        return new Response(JSON.stringify({ status: 'unknown' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch);

    const bot = loadBotConfigs()[0]!;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { ...bot, agentSelectionKey: bot.cliId } as BotDefaultsRow,
        sessionFallback: bot.cliId!,
        cliState: {
          options: [{ id: 'qodercli', label: 'qodercli', modelChoices: [] }],
          ttadkModelDefault: '',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });

    const qoderMenu = () => renderer!.root.findByProps({ id: 'bd-menu-agentQoderPermissionMode' });
    act(() => qoderMenu().props.onChange('acceptEdits'));

    let completed = new Promise<{ status: number; body: unknown }>(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]).toMatchObject({ qoderPermissionMode: 'acceptEdits' });

    // The field was not confirmed by the daemon: dirty stays set, so a second
    // save must carry the mode again instead of silently dropping it.
    completed = new Promise(resolve => { finishSave = resolve; });
    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      expect(await completed).toMatchObject({ status: 200, body: { ok: true } });
    });
    expect(saveBodies).toHaveLength(2);
    expect(saveBodies[1]).toMatchObject({ qoderPermissionMode: 'acceptEdits' });
  });

  it('preserves the unconfirmed Qoder draft across a parent resync that patches model/cliId', async () => {
    const appKey = 'cli_qoder_parent_resync';
    const initialBot = {
      larkAppId: appKey, larkAppSecret: 'fixture', cliId: 'qodercli', model: 'old-model',
    } as BotDefaultsRow;
    let currentBot: BotDefaultsRow = initialBot;

    // Old-daemon-like response: ok but no qoderPermissionMode key, with a model
    // change that makes the parent patch the bot prop and re-run the resync effect.
    vi.stubGlobal('fetch', (async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path === `/api/bots/${appKey}/agent` && init?.method === 'PUT') {
        saveBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true, cliId: 'qodercli', model: 'new-model' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (path.startsWith('/api/cli-options/models')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (path.startsWith('/api/cli-options/availability')) {
        return new Response(JSON.stringify({ status: 'unknown' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch);

    function Wrapper(): React.ReactElement {
      return React.createElement(BotAgentSection, {
        bot: currentBot,
        sessionFallback: 'qodercli',
        cliState: {
          options: [{ id: 'qodercli', label: 'qodercli', modelChoices: [] }],
          ttadkModelDefault: '',
          ttadkModelSuggestions: [],
        },
        patchBot: (_key: string, patch: Partial<BotDefaultsRow>) => {
          currentBot = { ...currentBot, ...patch };
          act(() => renderer?.update(React.createElement(Wrapper)));
        },
      });
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Wrapper));
    });
    act(() => renderer!.root.findByProps({ id: 'bd-menu-agentQoderPermissionMode' }).props.onChange('default'));

    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]).toMatchObject({ qoderPermissionMode: 'default' });

    // The parent resync (model patch) must not clear the unconfirmed draft/dirty.
    const menu = renderer!.root.findByProps({ id: 'bd-menu-agentQoderPermissionMode' });
    expect(menu.props.value).toBe('default');

    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(saveBodies).toHaveLength(2);
    expect(saveBodies[1]).toMatchObject({ qoderPermissionMode: 'default' });
  });
});
