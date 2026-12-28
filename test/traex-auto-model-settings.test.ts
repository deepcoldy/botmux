import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';
import { ModelPickerField } from '../src/dashboard/web/field-controls.js';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import { setLarkAppId, startIpcServer } from '../src/core/dashboard-ipc-server.js';
import { __testOnly_sessionAgentConfig } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { resolveSessionLaunchModelChoice } from '../src/core/session-model.js';
import { TraexAutoModelController, resolveTraexAutoModelRuntimeSettings } from '../src/services/traex-auto-model.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { detectModelCapabilitiesViaExec } from '../src/adapters/cli/model-catalog-json.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/adapters/cli/model-catalog-json.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/cli/model-catalog-json.js')>(),
  detectModelCapabilitiesViaExec: vi.fn(async () => [
    { slug: 'gpt-5.6-sol', serviceTiers: [], reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      contextVariants: [{ id: 'standard', contextWindow: 272000 }, { id: 'max', contextWindow: 800000 }] },
    { slug: 'future-live-model', serviceTiers: [], reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      contextVariants: [{ id: 'standard', contextWindow: 272000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] }] },
    { slug: 'gpt-6-astra', serviceTiers: [], reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      contextVariants: [{ id: 'standard', contextWindow: 272000 }, { id: 'max', contextWindow: 800000 }] },
    // Custom provider endpoint (e.g. Ark): only a base context window is
    // reported; standard/max windows are null and max mode is unsupported.
    { slug: 'custom-ark-model', serviceTiers: [], reasoningEfforts: ['low', 'high', 'max'],
      contextWindow: 1048576 },
  ]),
}));

describe('TraeX auto-model settings', () => {
  it('launches a retained topic model only for the same native session and unchanged policy', () => {
    const policy = { enabled: true as const, models: ['first', 'second'], queueTimeoutMs: 30_000 };
    const controller = new TraexAutoModelController(policy);
    controller.observeRunningModel('second');
    const session = { cliId: 'traex' as const, cliSessionId: 'native', traexAutoModelRuntime: controller.runtimeState('native') };
    const bot = { cliId: 'traex' as const, model: 'auto', traexAutoModel: policy };
    expect(resolveSessionLaunchModelChoice({ session }, bot).model).toBe('second');
    expect(resolveSessionLaunchModelChoice({ session: { ...session, cliSessionId: 'fresh' } }, bot).model).toBe('first');
    expect(resolveSessionLaunchModelChoice({ session }, { ...bot, traexAutoModel: { ...policy, reselectPerTurn: true } }).model).toBe('first');
  });

  it('round-trips ordered pools through disk, live registry, GET defaults and launch resolution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-auto-settings-'));
    const path = join(root, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    writeFileSync(path, JSON.stringify([{ larkAppId: 'auto_test', larkAppSecret: 'secret', cliId: 'traex' }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId('auto_test');
    const server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const save = (body: object) => fetch(`${base}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      const pool = { enabled: true, models: ['gpt-5.6-sol', 'gpt-6-astra', 'glm-5.1'], queueTimeoutMs: 12_000 };
      const saved = await save({ cliId: 'traex', model: 'auto', traexAutoModel: pool });
      expect(await saved.json()).toMatchObject({ ok: true, model: 'auto', traexAutoModel: pool });
      expect(saved.status).toBe(200);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].traexAutoModel).toEqual(pool);
      expect(getBot('auto_test').config.traexAutoModel).toEqual(pool);
      const defaults = await fetch(`${base}/api/bot-default-oncall`);
      expect(await defaults.json()).toMatchObject({ model: 'auto', traexAutoModel: pool });
      const loaded = loadBotConfigs()[0]!;
      expect(resolveSessionLaunchModelChoice({ session: { cliId: 'traex' } }, loaded)).toEqual({
        model: pool.models[0], traexAutoModel: pool,
      });
      // Old clients omitting the field preserve it; an invalid pool is atomic.
      expect((await save({ cliId: 'traex', model: 'auto' })).status).toBe(200);
      const configuredPool = { ...pool, previousSettings: {
        model: 'normal-model', reasoningEffort: 'xhigh', modelBackendVariant: 'max',
      }, modelSettings: {
        'gpt-5.6-sol': { reasoningEffort: 'xhigh', modelBackendVariant: 'max' },
        'gpt-6-astra': { reasoningEffort: 'high', modelBackendVariant: 'standard' },
        'glm-5.1': {},
      } };
      const configured = await save({ cliId: 'traex', model: 'auto', traexAutoModel: configuredPool });
      const configuredBody = await configured.json();
      expect(configuredBody.ok, JSON.stringify(configuredBody)).toBe(true);
      expect(configuredBody).toMatchObject({ traexAutoModel: configuredPool });
      expect(configured.status).toBe(200);
      expect(getBot('auto_test').config.traexAutoModel).toEqual(configuredPool);
      expect(loadBotConfigs()[0]!.traexAutoModel).toEqual(configuredPool);
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ traexAutoModel: configuredPool });
      const preflightPool = {
        enabled: true, models: ['gpt-5.6-sol'], queueTimeoutMs: 12_000,
        preflightLoadCheck: true, overloadThresholdPercent: 100, preflightTimeoutMs: 1_500,
        unknownLoadPolicy: 'skip', allOverloadedPolicy: 'lowest_load',
        modelSettings: { 'gpt-5.6-sol': { reasoningEffort: 'max', modelBackendVariant: 'max' } },
      };
      const preflightSaved = await save({ cliId: 'traex', model: 'auto', traexAutoModel: preflightPool });
      expect(preflightSaved.status).toBe(200);
      expect((await preflightSaved.json()).traexAutoModel).toEqual(preflightPool);
      const preflightLower = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...preflightPool, modelSettings: { 'gpt-5.6-sol': { reasoningEffort: 'high' } },
      } });
      expect(preflightLower.status).toBe(400);
      const preflightNotHighest = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...preflightPool, modelSettings: { 'gpt-5.6-sol': { reasoningEffort: 'xhigh' } },
      } });
      expect(preflightNotHighest.status).toBe(400);
      const invalidEffort = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...configuredPool, modelSettings: { 'gpt-6-astra': { reasoningEffort: 'ultra' } },
      } });
      expect(invalidEffort.status).toBe(400);
      const fixed = await save({ cliId: 'traex', model: 'future-live-model', reasoningEffort: 'xhigh',
        modelBackendVariant: 'standard', traexAutoModel: null });
      expect(fixed.status).toBe(200);
      expect((await fixed.json()).reasoningEffort).toBe('xhigh');
      expect(loadBotConfigs()[0]!.reasoningEffort).toBe('xhigh');
      const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
      const launch = __testOnly_sessionAgentConfig({ larkAppId: 'auto_test', session: { cliId: 'traex', reasoningEffort: 'xhigh' } } as any, getBot('auto_test').config);
      expect(launch.reasoningEffort).toBe('xhigh');
      update.mockRestore();
      const rejected = await save({ cliId: 'traex', model: 'seed-code', reasoningEffort: 'ultra',
        traexAutoModel: { enabled: true, models: ['seed-code'], modelSettings: { 'seed-code': {} } } });
      expect(rejected.status).toBe(400);
      expect(getBot('auto_test').config.model).toBe('future-live-model');
      expect((await save({ cliId: 'traex', model: 'auto', reasoningEffort: '', traexAutoModel: configuredPool })).status).toBe(200);

      const before = readFileSync(path, 'utf8');
      expect((await save({ cliId: 'traex', model: 'auto', traexAutoModel: { ...pool, models: ['auto'] } })).status).toBe(400);
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect((await save({ cliId: 'traex', model: 'auto', traexAutoModel: null })).status).toBe(400);
      const disabled = await save({ cliId: 'traex', model: '', reasoningEffort: '', modelBackendVariant: '', traexAutoModel: null });
      expect(disabled.status).toBe(200);
      expect(getBot('auto_test').config.traexAutoModel).toBeUndefined();
      const inherited = loadBotConfigs()[0]!;
      expect(inherited.model).toBeUndefined();
      expect(inherited.reasoningEffort).toBeUndefined();
      expect(inherited.modelBackendVariant).toBeUndefined();
      expect(resolveSessionLaunchModelChoice({ session: { cliId: 'traex' } }, inherited).model).toBeUndefined();
      expect(resolveSessionLaunchModelChoice({ session: { cliId: 'claude-code' } }, {
        cliId: 'claude-code', model: 'auto', traexAutoModel: pool as any,
      })).toEqual({ model: 'auto' });
    } finally {
      await server.close();
      setLarkAppId('');
      __testOnly_resetBotRegistry();
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('accepts an explicit Standard variant for a variant-less catalog model and rejects Max', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-auto-variant-'));
    const path = join(root, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = path;
    writeFileSync(path, JSON.stringify([{ larkAppId: 'auto_variant', larkAppSecret: 'secret', cliId: 'traex' }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId('auto_variant');
    const server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const save = (body: object) => fetch(`${base}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      const pool = {
        enabled: true, trigger: 'quota' as const, queueTimeoutMs: 30_000,
        models: ['custom-ark-model', 'gpt-6-astra'],
        modelSettings: {
          // Catalog reports only context_window for the custom endpoint.
          'custom-ark-model': { reasoningEffort: 'max', modelBackendVariant: 'standard' },
          // A catalog model with real variant rows keeps its explicit Max.
          'gpt-6-astra': { reasoningEffort: 'high', modelBackendVariant: 'max' },
        },
      };
      const saved = await save({ cliId: 'traex', model: 'auto', traexAutoModel: pool });
      expect(saved.status).toBe(200);
      const body = await saved.json();
      expect(body.ok, JSON.stringify(body)).toBe(true);
      expect(body.traexAutoModel).toEqual(pool);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].traexAutoModel).toEqual(pool);
      expect(getBot('auto_variant').config.traexAutoModel).toEqual(pool);
      const defaults = await fetch(`${base}/api/bot-default-oncall`);
      expect(defaults.status).toBe(200);
      expect((await defaults.json()).traexAutoModel).toMatchObject(pool);
      // Max is not declared for the custom model: atomic 400, disk untouched.
      const before = readFileSync(path, 'utf8');
      const rejectedMax = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...pool, modelSettings: { 'custom-ark-model': { modelBackendVariant: 'max' } },
      } });
      expect(rejectedMax.status).toBe(400);
      expect(await rejectedMax.json()).toMatchObject({ error: 'invalid_traex_auto_model' });
      expect(readFileSync(path, 'utf8')).toBe(before);
      // Unsupported reasoning effort is still rejected by the same catalog rule.
      const rejectedEffort = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...pool, modelSettings: { 'custom-ark-model': { reasoningEffort: 'ultra' } },
      } });
      expect(rejectedEffort.status).toBe(400);
      expect(readFileSync(path, 'utf8')).toBe(before);
      // Preflight mode keeps its strongest-effort rule for the variant-less model.
      const preflightPool = {
        enabled: true, trigger: 'capacity' as const, queueTimeoutMs: 30_000,
        preflightLoadCheck: true, models: ['custom-ark-model'],
        modelSettings: { 'custom-ark-model': { reasoningEffort: 'max' as const, modelBackendVariant: 'standard' as const } },
      };
      const preflightOk = await save({ cliId: 'traex', model: 'auto', traexAutoModel: preflightPool });
      expect(preflightOk.status, await preflightOk.text()).toBe(200);
      const preflightLower = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        ...preflightPool,
        modelSettings: { 'custom-ark-model': { reasoningEffort: 'high', modelBackendVariant: 'standard' } },
      } });
      expect(preflightLower.status).toBe(400);
      // The rejected save is atomic: the previously accepted max-effort entry survives.
      const persisted = JSON.parse(readFileSync(path, 'utf8'))[0].traexAutoModel;
      expect(persisted.preflightLoadCheck).toBe(true);
      expect(persisted.modelSettings['custom-ark-model']).toEqual({
        reasoningEffort: 'max', modelBackendVariant: 'standard',
      });
      // The accepted Standard entry survives a config reload.
      const reloaded = loadBotConfigs()[0]!;
      expect(reloaded.traexAutoModel?.modelSettings?.['custom-ark-model']).toEqual({
        reasoningEffort: 'max', modelBackendVariant: 'standard',
      });
      // Catalogs that DO declare variants stay strict: future-live-model only
      // advertises standard, so an undeclared Max is rejected atomically.
      const strictBefore = readFileSync(path, 'utf8');
      const undeclaredMax = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        enabled: true, models: ['future-live-model'], queueTimeoutMs: 30_000,
        modelSettings: { 'future-live-model': { modelBackendVariant: 'max' } },
      } });
      expect(undeclaredMax.status).toBe(400);
      expect(await undeclaredMax.json()).toMatchObject({ error: 'invalid_traex_auto_model' });
      expect(readFileSync(path, 'utf8')).toBe(strictBefore);
      // A failed/empty catalog probe fails open (lag tolerance): the explicit
      // standard tier is accepted rather than rejected on a missing capability.
      vi.mocked(detectModelCapabilitiesViaExec).mockResolvedValueOnce(null);
      const catalogMissing = await save({ cliId: 'traex', model: 'auto', traexAutoModel: {
        enabled: true, models: ['custom-ark-model'], queueTimeoutMs: 30_000,
        modelSettings: { 'custom-ark-model': { modelBackendVariant: 'standard' } },
      } });
      expect(catalogMissing.status, await catalogMissing.text()).toBe(200);
      expect(JSON.parse(readFileSync(path, 'utf8'))[0].traexAutoModel
        .modelSettings['custom-ark-model']).toEqual({ modelBackendVariant: 'standard' });
    } finally {
      await server.close();
      setLarkAppId('');
      __testOnly_resetBotRegistry();
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('starts off, edits order, and saves the virtual model with only configured entries', async () => {
    const previous = globalThis.fetch;
    let saved: any;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') saved = JSON.parse(init.body as string);
      return { ok: true, status: 200, json: async () => init?.method === 'PUT'
        ? { ok: true, cliId: 'traex', model: 'auto', traexAutoModel: saved.traexAutoModel }
        : { models: ['m1', 'm2', 'm3'], source: 'live', profiles: [] } };
    }) as any;
    const patchBot = vi.fn();
    let rendered: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => {
        rendered = TestRenderer.create(createElement(BotAgentSection, {
          bot: { larkAppId: 'auto_ui', cliId: 'traex', model: 'm1' }, sessionFallback: 'traex',
          cliState: { options: [{ id: 'traex', label: 'TraeX' }], ttadkModelDefault: '', ttadkModelSuggestions: [] }, patchBot,
        }));
      });
      const root = rendered!.root;
      expect(root.findByProps({ 'data-input': 'autoModelEnabled' }).props.checked).toBe(false);
      act(() => root.findByProps({ 'data-input': 'autoModelEnabled' }).props.onChange({ currentTarget: { checked: true } }));
      expect(root.findByProps({ 'data-input': 'autoModelPreflightLoadCheck' }).props.checked).toBe(false);
      expect(root.findByProps({ 'data-input': 'autoModelReselectPerTurn' }).props.checked).toBe(false);
      expect(root.findAllByType('span').some(span => span.children.includes('话题内每轮重新择优'))).toBe(true);
      act(() => root.findByProps({ 'data-action': 'autoModelAdd' }).props.onClick());
      act(() => root.findAllByType(ModelPickerField).find(field => field.props.dataInput === 'autoModel1')!.props.onChange('m2'));
      act(() => root.findAllByProps({ 'aria-label': '上移模型' })[1]!.props.onClick());
      act(() => root.findByProps({ dataInput: 'autoModelEffort0' }).props.onChange('medium'));
      act(() => root.findByProps({ dataInput: 'autoModelContext0' }).props.onChange('max'));
      act(() => root.findByProps({ 'data-input': 'autoModelPreflightLoadCheck' }).props.onChange({ currentTarget: { checked: true } }));
      act(() => root.findByProps({ 'data-input': 'autoModelOverloadThreshold' }).props.onChange({ currentTarget: { value: '110' } }));
      act(() => root.findByProps({ 'data-input': 'autoModelPreflightTimeout' }).props.onChange({ currentTarget: { value: '1.5' } }));
      expect(root.findByProps({ dataInput: 'autoModelEffort0' }).props.value).toBe('high');
      expect(root.findByProps({ dataInput: 'autoModelEffort0' }).props.disabled).toBe(true);
      act(() => root.findByProps({ dataInput: 'autoModelTrigger' }).props.onChange('quota'));
      expect(root.findByProps({ dataInput: 'autoModelEffort0' }).props.value).toBe('medium');
      expect(root.findByProps({ dataInput: 'autoModelEffort0' }).props.disabled).toBe(false);
      act(() => root.findByProps({ dataInput: 'autoModelTrigger' }).props.onChange('capacity'));
      act(() => root.findByProps({ 'data-input': 'autoModelPreflightLoadCheck' }).props.onChange({ currentTarget: { checked: true } }));
      act(() => root.findByProps({ 'data-input': 'autoModelTimeout' }).props.onChange({ currentTarget: { value: '15' } }));
      await act(async () => { await root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      expect(saved).toMatchObject({ model: 'auto', traexAutoModel: { enabled: true, models: ['m2', 'm1'],
        modelSettings: { m2: { reasoningEffort: 'high', modelBackendVariant: 'max' }, m1: { reasoningEffort: 'high' } },
        preflightLoadCheck: true, overloadThresholdPercent: 110, preflightTimeoutMs: 1_500,
        unknownLoadPolicy: 'skip', allOverloadedPolicy: 'lowest_load',
        reselectPerTurn: false, queueTimeoutMs: 15_000, switchCooldownMs: 60_000 } });
      expect(patchBot).toHaveBeenLastCalledWith('auto_ui', expect.objectContaining({ traexAutoModel: saved.traexAutoModel }));
    } finally {
      if (rendered) act(() => rendered!.unmount());
      globalThis.fetch = previous;
    }
  });

  it('restores the saved switch after reload and recovers unfinished preferences when enabled again', async () => {
    const previous = globalThis.fetch;
    const entries = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => { entries.set(key, value); },
      removeItem: (key: string) => { entries.delete(key); },
    } });
    let saved: any;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') saved = JSON.parse(init.body as string);
      return { ok: true, status: 200, json: async () => init?.method === 'PUT'
        ? { ok: true, cliId: 'traex', model: 'auto', traexAutoModel: saved.traexAutoModel }
        : { models: ['GPT-6.1-Sol'], source: 'live', modelCapabilities: [{
          slug: 'GPT-6.1-Sol', serviceTiers: [], reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          contextVariants: [{ id: 'standard', contextWindow: 475000 }, { id: 'max', contextWindow: 800000 }],
        }] } };
    }) as any;
    const props = {
      bot: { larkAppId: 'auto_draft', cliId: 'traex', model: 'GPT-6.1-Sol' },
      sessionFallback: 'traex', cliState: { options: [{ id: 'traex', label: 'TraeX' }],
        ttadkModelDefault: '', ttadkModelSuggestions: [] }, patchBot: vi.fn(),
    };
    let rendered: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => { rendered = TestRenderer.create(createElement(BotAgentSection, props)); });
      act(() => rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.onChange({ currentTarget: { checked: true } }));
      expect(rendered!.root.findByProps({ dataInput: 'autoModelEffort0' }).props.value).toBe('xhigh');
      expect(rendered!.root.findByProps({ dataInput: 'autoModelContext0' }).props.value).toBe('max');
      act(() => rendered!.root.findByProps({ dataInput: 'autoModelContext0' }).props.onChange('standard'));
      act(() => rendered!.root.findByProps({ 'data-input': 'autoModelReselectPerTurn' }).props.onChange({ currentTarget: { checked: true } }));
      expect(entries.size).toBe(1); // persisted at edit edge, before refresh
      act(() => rendered!.unmount());
      await act(async () => { rendered = TestRenderer.create(createElement(BotAgentSection, { ...props, bot: { ...props.bot } })); });
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.checked).toBe(false);
      expect(rendered!.root.findByProps({ dataInput: 'agentModel' }).props.value).toBe(props.bot.model);
      expect(rendered!.root.findAllByProps({ 'data-input': 'autoModelReselectPerTurn' })).toHaveLength(0);
      expect(entries.size).toBe(1);
      act(() => rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.onChange({ currentTarget: { checked: true } }));
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelReselectPerTurn' }).props.checked).toBe(true);
      expect(rendered!.root.findByProps({ dataInput: 'autoModelContext0' }).props.value).toBe('standard');
      expect(rendered!.root.findByProps({ dataInput: 'autoModelEffort0' }).props.value).toBe('xhigh');
      await act(async () => { await rendered!.root.findByProps({ 'data-action': 'save-auto-model' }).props.onClick(); });
      expect(saved.traexAutoModel.modelSettings['GPT-6.1-Sol']).toEqual({ reasoningEffort: 'xhigh', modelBackendVariant: 'standard' });
      expect(saved.traexAutoModel.reselectPerTurn).toBe(true);
      expect(entries.size).toBe(0);
    } finally {
      if (rendered) act(() => rendered!.unmount());
      globalThis.fetch = previous;
      vi.unstubAllGlobals();
    }
  });

  it('keeps a saved feature enabled through an unsaved cancellation, then saves disabling without losing its draft', async () => {
    const previous = globalThis.fetch;
    const entries = new Map<string, string>();
    const pool = { enabled: true as const, models: ['saved-model'], queueTimeoutMs: 30_000 };
    const draft = { enabled: false, models: ['draft-model'], reselectPerTurn: true,
      modelSettings: { 'draft-model': { reasoningEffort: 'high', modelBackendVariant: 'standard' } },
      timeoutSeconds: '15', cooldownSeconds: '45' };
    // Existing v1 storage may still contain an unsaved switch.
    entries.set('botmux:traex-auto-model-draft:v1:auto_saved', JSON.stringify({ version: 1, draft }));
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => { entries.set(key, value); },
      removeItem: (key: string) => { entries.delete(key); },
    } });
    let saved: any;
    let bot: any = { larkAppId: 'auto_saved', cliId: 'traex', model: 'auto', traexAutoModel: pool };
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        saved = JSON.parse(init.body as string);
        bot = { ...bot, model: saved.model, traexAutoModel: saved.traexAutoModel ?? undefined };
      }
      return { ok: true, status: 200, json: async () => init?.method === 'PUT'
        ? { ok: true, cliId: 'traex', model: bot.model, traexAutoModel: bot.traexAutoModel }
        : { models: ['saved-model', 'draft-model'], source: 'live' } };
    }) as any;
    const props = { sessionFallback: 'traex', cliState: {
      options: [{ id: 'traex', label: 'TraeX' }], ttadkModelDefault: '', ttadkModelSuggestions: [],
    }, patchBot: vi.fn() };
    let rendered: TestRenderer.ReactTestRenderer | undefined;
    const mount = async () => {
      await act(async () => { rendered = TestRenderer.create(createElement(BotAgentSection, { ...props, bot: { ...bot } })); });
    };
    const toggle = (checked: boolean) => act(() =>
      rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.onChange({ currentTarget: { checked } }));
    try {
      await mount();
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.checked).toBe(true);
      toggle(false);
      act(() => rendered!.unmount());
      await mount();
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.checked).toBe(true);
      expect(rendered!.root.findByProps({ dataInput: 'autoModel0' }).props.value).toBe('draft-model');
      toggle(false);
      await act(async () => { await rendered!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      expect(saved).toMatchObject({ model: '', reasoningEffort: '', modelBackendVariant: '', traexAutoModel: null });
      expect(entries.size).toBe(1);
      act(() => rendered!.unmount());
      await mount();
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelEnabled' }).props.checked).toBe(false);
      toggle(true);
      expect(rendered!.root.findByProps({ dataInput: 'autoModel0' }).props.value).toBe('draft-model');
      expect(rendered!.root.findByProps({ dataInput: 'autoModelEffort0' }).props.value).toBe('high');
      expect(rendered!.root.findByProps({ dataInput: 'autoModelContext0' }).props.value).toBe('standard');
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelTimeout' }).props.value).toBe('15');
      expect(rendered!.root.findByProps({ 'data-input': 'autoModelReselectPerTurn' }).props.checked).toBe(true);
    } finally {
      if (rendered) act(() => rendered!.unmount());
      globalThis.fetch = previous;
      vi.unstubAllGlobals();
    }
  });
});


describe('Auto shared defaults on daemon launch', () => {
  it.each([
    { reasoningEffort: 'high', modelBackendVariant: 'standard' },
    { reasoningEffort: 'ultra', modelBackendVariant: 'max' },
  ])('keeps a hand-written pool and shared defaults when static capabilities lag (%j)', settings => {
    const models = ['gpt-6-astra', 'gpt-5.6-sol', 'glm-5.1'];
    const pool = { enabled: true, models, modelSettings: {
      'gpt-6-astra': settings,
      'gpt-5.6-sol': { reasoningEffort: 'xhigh', modelBackendVariant: 'max' },
    } };
    const parsed = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'handwritten_auto', larkAppSecret: 'fixture', cliId: 'traex', model: 'auto',
      reasoningEffort: 'high', modelBackendVariant: 'standard', traexAutoModel: pool,
    }]))[0]!;
    expect(parsed.model).toBe('auto');
    expect(parsed.traexAutoModel).toMatchObject(pool);
    expect(parsed.traexAutoModel!.models).toEqual(models);
    expect(parsed.reasoningEffort).toBe('high');
    expect(parsed.modelBackendVariant).toBe('standard');
    const launch = resolveSessionLaunchModelChoice({ session: { cliId: 'traex' } }, parsed);
    expect(launch).toMatchObject({ model: models[0], traexAutoModel: pool });
    const controller = new TraexAutoModelController(parsed.traexAutoModel!);
    expect(controller.currentModel()).toBe(models[0]);
  });
  it.each([
    { modelSettings: { 'gpt-6-astra': { reasoningEffort: 'typo' } } },
    { modelSettings: { 'gpt-6-astra': { modelBackendVariant: 'giant' } } },
    { models: ['gpt-6-astra', 'GPT-6-ASTRA'] },
    { models: ['auto'] }, { queueTimeoutMs: 0 }, { switchCooldownMs: 1.5 },
  ])('still rejects structurally invalid hand-written pools (%j)', changed => {
    const parsed = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'invalid_auto', larkAppSecret: 'fixture', cliId: 'traex', model: 'auto',
      traexAutoModel: { enabled: true, models: ['gpt-6-astra'], ...changed },
    }]))[0]!;
    expect(parsed.model).toBeUndefined();
    expect(parsed.traexAutoModel).toBeUndefined();
  });
  it('keeps shared effort for an inheriting backup when the preferred model has native defaults', () => {
    const parsed = parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'shared_defaults', larkAppSecret: 'fixture', cliId: 'traex', model: 'auto', reasoningEffort: 'high', traexAutoModel: { enabled: true, models: ['seed-code', 'gpt-5.5'], modelSettings: { 'seed-code': {} } } }]))[0]!;
    expect(parsed.reasoningEffort).toBe('high');
  });

  it('resolves an explicit Standard candidate while backups keep their tiers and unset candidates stay default', () => {
    const pool = {
      enabled: true as const,
      models: ['custom-ark-model', 'deepseek-backup', 'plain-model'],
      queueTimeoutMs: 30_000,
      modelSettings: {
        'custom-ark-model': { reasoningEffort: 'max' as const, modelBackendVariant: 'standard' as const },
        'deepseek-backup': { reasoningEffort: 'max' as const, modelBackendVariant: 'max' as const },
        'plain-model': {},
      },
    };
    expect(resolveTraexAutoModelRuntimeSettings(pool, 'custom-ark-model')).toEqual({
      reasoningEffort: 'max', modelBackendVariant: 'standard',
    });
    expect(resolveTraexAutoModelRuntimeSettings(pool, 'deepseek-backup')).toEqual({
      reasoningEffort: 'max', modelBackendVariant: 'max',
    });
    // An explicit empty entry is the model-native-default sentinel.
    expect(resolveTraexAutoModelRuntimeSettings(pool, 'plain-model')).toEqual({});
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-standard', resume: false, modelBackendVariant: 'standard',
    });
    const variantIndex = args.indexOf('model_backend_variant="standard"');
    expect(variantIndex).toBeGreaterThan(0);
    expect(args[variantIndex - 1]).toBe('-c');
  });
});
