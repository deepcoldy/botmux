import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { applyConfigField, findConfigField } from '../src/services/bot-config-store.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const appId = 'cli_dashboard_effort';
const flash = 'minimax/MiniMax-M3.1-Flash';
const originalFetch = globalThis.fetch;
let dir: string | undefined;
let configPath: string;
let server: IpcServerHandle | undefined;
let renderer: TestRenderer.ReactTestRenderer | undefined;
let finishSave: ((result: { status: number; body: unknown }) => void) | undefined;
let failSave: ((error: unknown) => void) | undefined;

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
  finishSave = undefined;
  failSave = undefined;
});

function stored(): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath, 'utf8'))[0];
}

async function renderStored(): Promise<void> {
  if (renderer) act(() => renderer!.unmount());
  const bot = loadBotConfigs()[0]!;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(BotAgentSection, {
      bot: { ...bot, agentSelectionKey: bot.cliId } as BotDefaultsRow,
      sessionFallback: bot.cliId!,
      cliState: {
        options: [{ id: bot.cliId!, label: bot.cliId!, modelChoices: [bot.model!, flash, 'minimax/MiniMax-M3'] }],
        ttadkModelDefault: '',
        ttadkModelSuggestions: [],
      },
      patchBot: () => undefined,
    }));
  });
}

async function setup(cliId: string, model: string, reasoningEffort?: string): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-effort-save-'));
  configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId, model, reasoningEffort }]));
  loadBotConfigs().forEach(registerBot);
  setLarkAppId(appId);
  server = await startIpcServer({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  // Keep model discovery local; send the component's actual save payload to
  // the real IPC write handler so an accidental empty value reaches disk.
  vi.stubGlobal('fetch', (async (url, init) => {
    const path = String(url);
    if (path === `/api/bots/${appId}/agent` && init?.method === 'PUT') {
      try {
        const response = await originalFetch(`${base}/api/bot-agent`, init);
        finishSave?.({ status: response.status, body: await response.clone().json() });
        return response;
      } catch (error) {
        failSave?.(error);
        throw error;
      }
    }
    if (path.startsWith('/api/cli-options/models?')) {
      return new Response(JSON.stringify({ models: [], source: 'static' }));
    }
    if (path.startsWith('/api/cli-options/availability?')) {
      return new Response(JSON.stringify({ status: 'unknown' }));
    }
    throw new Error(`Unexpected request: ${path}`);
  }) as typeof fetch);
  await renderStored();
}

function effortPicker() {
  return renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' });
}

async function save(expectedStatus = 200): Promise<void> {
  const completed = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    finishSave = resolve;
    failSave = reject;
  });
  await act(async () => {
    renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
    const result = await completed;
    expect(result.status).toBe(expectedStatus);
    if (expectedStatus === 200) expect(result.body).toMatchObject({ ok: true });
  });
}

describe('Dashboard reasoning effort save and reload', () => {
  it.each([
    ['minimax', flash],
    ['minimax', `${flash}#thinking`],
    ['zcode', 'grok-4.6'],
    ['remote-runner', 'gpt-6-astra'],
    ['doubao', 'GPT-6.1 Sol'],
  ])('preserves an untouched %s effort through the real save handler (%s)', async (cliId, model) => {
    await setup(cliId, model, 'high');
    await save();
    expect(stored().reasoningEffort).toBe('high');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBe('high');
    await renderStored();
    expect(effortPicker().props.value).toBe('high');
  });

  it('preserves the untouched Antigravity tier legacy effort through the real form save', async () => {
    // P2-3: the real BotAgentSection always submitted reasoningEffort, and the
    // loaded config filters the tier model's legacy level to ''; an untouched save
    // must therefore omit the field so the server keeps the disk pair instead of
    // treating the empty picker as an explicit clear.
    await setup('antigravity', 'gemini-4-neon-high', 'high');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
    expect(effortPicker().props.value).toBe('');
    await save();
    expect(stored()).toMatchObject({ cliId: 'antigravity', model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();
  });

  it('purges a permanently illegal Antigravity level on an untouched base-model save', async () => {
    // R2-P2-2: legacy disk has gemini-4-neon + ultra (filtered out of memory at
    // load, picker empty). An untouched save omits the field; the server must
    // reconcile the inherited illegal value instead of returning 400.
    await setup('antigravity', 'gemini-4-neon', 'ultra');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
    await save();
    expect(stored()).toMatchObject({ cliId: 'antigravity', model: 'gemini-4-neon' });
    expect(stored().reasoningEffort).toBeUndefined();
  });

  it('restores the Antigravity legacy effort in the real form when switching tier to a base model', async () => {
    await setup('antigravity', 'gemini-4-neon-high', 'high');
    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange('gemini-4-neon'));
    await save();
    expect(stored()).toMatchObject({ cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');
    await renderStored();
    expect(effortPicker().props.value).toBe('high');
  });

  it('preserves an untouched Linbo local effort through real saves and restores it on cloud models', async () => {
    const local = 'local:qwen4_35b_a3b';
    const cloud = 'ap/doubao-seed-2.1-lite';
    await setup('linbo', local, 'high');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBe('high');
    expect(effortPicker().props.value).toBe('');
    expect(effortPicker().props.disabled).toBe(true);

    const explicitSamePair = await originalFetch(`http://127.0.0.1:${server!.port}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'linbo', model: local, reasoningEffort: 'high' }),
    });
    expect(explicitSamePair.status).toBe(400);
    expect(stored().reasoningEffort).toBe('high');

    await save();
    expect(stored()).toMatchObject({ cliId: 'linbo', model: local, reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');

    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange(cloud));
    expect(effortPicker().props.value).toBe('high');
    await save();
    expect(stored()).toMatchObject({ model: cloud, reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');

    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange(local));
    expect(effortPicker().props.value).toBe('');
    await save();
    expect(stored()).toMatchObject({ model: local, reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');

    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange(cloud));
    act(() => effortPicker().props.onChange(''));
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
  });

  it('rejects an explicit cloud effort edit after switching local without clearing the stored pair', async () => {
    const local = 'local:qwen4_35b_a3b';
    const cloud = 'ap/doubao-seed-2.1-lite';
    await setup('linbo', cloud, 'high');
    act(() => effortPicker().props.onChange('max'));
    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange(local));
    expect(effortPicker().props.value).toBe('');

    await save(400);
    expect(stored()).toMatchObject({ cliId: 'linbo', model: cloud, reasoningEffort: 'high' });
    expect(getBot(appId).config).toMatchObject({ model: cloud, reasoningEffort: 'high' });

    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange(cloud));
    expect(effortPicker().props.value).toBe('max');
    await save();
    expect(stored()).toMatchObject({ model: cloud, reasoningEffort: 'max' });
  });

  it('purges an illegal inherited Linbo level on an untouched save and rejects an explicit local effort', async () => {
    const local = 'local:qwen4_35b_a3b';
    await setup('linbo', local, 'ultra');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
    expect(effortPicker().props.value).toBe('');
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');

    const response = await originalFetch(`http://127.0.0.1:${server!.port}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'linbo', model: local, reasoningEffort: 'high' }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
    expect(stored()).not.toHaveProperty('reasoningEffort');
  });

  it('keeps an inherited Linbo effort across /config local and cloud model writes', async () => {
    const local = 'local:qwen4_35b_a3b';
    const cloud = 'ap/doubao-seed-2.1-lite';
    await setup('linbo', cloud, 'high');
    expect(await applyConfigField(appId, findConfigField('idleSuspendMinutes')!, 30)).toMatchObject({ ok: true });
    expect(stored()).toMatchObject({ model: cloud, reasoningEffort: 'high', idleSuspendMinutes: 30 });

    expect(await applyConfigField(appId, findConfigField('model')!, local)).toMatchObject({ ok: true });
    expect(stored()).toMatchObject({ model: local, reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBe('high');

    expect(await applyConfigField(appId, findConfigField('reasoningEffort')!, 'high'))
      .toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });
    expect(await applyConfigField(appId, findConfigField('model')!, cloud)).toMatchObject({ ok: true });
    expect(stored()).toMatchObject({ model: cloud, reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');
  });

  it('offers the five verified MiniMax levels and persists both selection and explicit clearing', async () => {
    await setup('minimax', flash);
    const picker = effortPicker();
    expect(picker.props.value).toBe('');
    expect(picker.props.options.map((option: { value: string }) => option.value))
      .toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    act(() => picker.props.onChange('max'));
    await save();
    expect(stored().reasoningEffort).toBe('max');
    await renderStored();
    expect(effortPicker().props.value).toBe('max');
    act(() => effortPicker().props.onChange(''));
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
  });

  it('saves Doubao max to disk, reloads it and preserves it on an unchanged save', async () => {
    await setup('doubao', 'GPT-6.1 Sol');
    expect(effortPicker().props.options.map((option: { value: string }) => option.value))
      .toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    act(() => effortPicker().props.onChange('max'));
    await save();
    expect(stored()).toMatchObject({ cliId: 'doubao', model: 'GPT-6.1 Sol', reasoningEffort: 'max' });
    expect(loadBotConfigs()[0]).toMatchObject({ model: 'GPT-6.1 Sol', reasoningEffort: 'max' });
    await renderStored();
    expect(effortPicker().props.value).toBe('max');
    await save();
    expect(stored().reasoningEffort).toBe('max');
    act(() => effortPicker().props.onChange(''));
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
  });

  it.each(['', 'minimax/MiniMax-M3', 'minimax/MiniMax-M3.1-Flash-Preview', 'other/MiniMax-M3.1-Flash'])(
    'does not advertise MiniMax effort for an unverified model: %s', async model => {
      await setup('minimax', model);
      expect(effortPicker().props.options.map((option: { value: string }) => option.value)).toEqual(['']);
      await save();
      expect(stored()).not.toHaveProperty('reasoningEffort');
    },
  );

  it('clears the selected effort when the user changes to an unsupported MiniMax model', async () => {
    await setup('minimax', flash, 'high');
    act(() => renderer!.root.findByProps({ dataInput: 'agentModel' }).props.onChange('minimax/MiniMax-M3'));
    expect(effortPicker().props.value).toBe('');
    expect(effortPicker().props.options.map((option: { value: string }) => option.value)).toEqual(['']);
    await save();
    expect(stored()).toMatchObject({ model: 'minimax/MiniMax-M3' });
    expect(stored()).not.toHaveProperty('reasoningEffort');
  });
});

describe('Dashboard reasoning effort for Pi', () => {
  it('offers the five Pi levels and saves one even without an explicit model', async () => {
    // Pi 未显式配置模型（跟 CLI 默认）也必须能选思考档位：档位经 `--thinking`
    // 独立于 `--model` 生效。
    await setup('pi', '');
    const picker = effortPicker();
    expect(picker.props.value).toBe('');
    expect(picker.props.options.map((option: { value: string }) => option.value))
      .toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    act(() => picker.props.onChange('xhigh'));
    await save();
    expect(stored()).toMatchObject({ cliId: 'pi', reasoningEffort: 'xhigh' });
    expect(loadBotConfigs()[0]!.reasoningEffort).toBe('xhigh');
    await renderStored();
    expect(effortPicker().props.value).toBe('xhigh');
  });

  it('persists an explicit clear back to the Pi native default', async () => {
    await setup('pi', '', 'high');
    await renderStored();
    expect(effortPicker().props.value).toBe('high');
    act(() => effortPicker().props.onChange(''));
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
    await renderStored();
    expect(effortPicker().props.value).toBe('');
  });

  it('drops a hand-edited ultra at config load and keeps it out of a re-save', async () => {
    // `ultra` 不在 Pi 与 BotMux 的档位交集里：配置加载必须丢弃，不得进 Pi 启动。
    await setup('pi', 'grok-4.6', 'ultra');
    expect(loadBotConfigs()[0]!.reasoningEffort).toBeUndefined();
    expect(effortPicker().props.value).toBe('');
    await save();
    expect(stored()).not.toHaveProperty('reasoningEffort');
  });
});

describe('Dashboard reasoning effort save for TTADK Codex', () => {
  it('accepts a TTADK-catalog-advertised effort (max) on save and rejects an unsupported one (ultra)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-ttadk-effort-save-'));
    const fakeTtadk = join(dir, 'ttadk');
    writeFileSync(fakeTtadk, `#!/bin/sh
if [ "$1" = "models" ]; then
  printf '%s\\n' '{"defaultModel":"gateway/new-model","models":[{"id":"gateway/new-model","displayName":"New Gateway Model","supportedReasoningLevels":["high","max"]}]}'
  exit 0
fi
exit 0
`);
    chmodSync(fakeTtadk, 0o755);
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH ?? ''}`);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'fixture',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'gateway/new-model',
    }]));
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    const okRes = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'gateway/new-model', reasoningEffort: 'max' }),
    });
    expect(okRes.status).toBe(200);
    expect(stored()).toMatchObject({ cliId: 'codex', wrapperCli: 'ttadk codex', model: 'gateway/new-model', reasoningEffort: 'max' });

    const badRes = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'gateway/new-model', reasoningEffort: 'ultra' }),
    });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
  });

  it('legacy Antigravity bots.json with model+effort allows switching to tier/orchestrator/base models and unrelated edits via /config and Dashboard while rejecting explicit incompatible effort', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-agy-legacy-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    const seedLegacy = () => {
      __testOnly_resetBotRegistry();
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'fixture',
        cliId: 'antigravity',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      }]));
      loadBotConfigs().forEach(registerBot);
      setLarkAppId(appId);
    };
    seedLegacy();
    // Config load filters the legacy incompatible effort from memory without failing boot.
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();

    // 1. /config & /models write path (applyConfigField):
    // 1a. Editing an unrelated field succeeds without breaking on legacy disk pair.
    const unrelated = await applyConfigField(appId, findConfigField('idleSuspendMinutes')!, 30);
    expect(unrelated.ok).toBe(true);
    expect(stored()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high', idleSuspendMinutes: 30 });

    // 1b. Switching model to another built-in tier model succeeds and clears legacy disk effort.
    const toXhigh = await applyConfigField(appId, findConfigField('model')!, 'gemini-4-neon-xhigh');
    expect(toXhigh.ok).toBe(true);
    expect(stored().model).toBe('gemini-4-neon-xhigh');
    expect(stored().reasoningEffort).toBeUndefined();
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();

    // 1c. Switching legacy config to orchestrator model succeeds and clears legacy disk effort.
    seedLegacy();
    const toOrch = await applyConfigField(appId, findConfigField('model')!, 'gemini-pro-orchestrator');
    expect(toOrch.ok).toBe(true);
    expect(stored().model).toBe('gemini-pro-orchestrator');
    expect(stored().reasoningEffort).toBeUndefined();
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();

    // 1d. Switching legacy config to an effort-capable base model retains compatible effort on disk and restores memory.
    seedLegacy();
    const toBase = await applyConfigField(appId, findConfigField('model')!, 'gemini-4-neon');
    expect(toBase.ok).toBe(true);
    expect(stored()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');

    // 1e. Explicitly setting reasoningEffort on a disallowed model is still rejected.
    seedLegacy();
    const explicitBad = await applyConfigField(appId, findConfigField('reasoningEffort')!, 'high');
    expect(explicitBad).toMatchObject({ ok: false, reason: 'reasoning_effort_not_supported_by_model' });

    // 2. Dashboard /api/bot-agent PUT path:
    seedLegacy();
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    // 2a. Switching model without explicit reasoningEffort field auto-clears legacy effort.
    const dashToXhigh = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-xhigh' }),
    });
    expect(dashToXhigh.status).toBe(200);
    expect(stored().model).toBe('gemini-4-neon-xhigh');
    expect(stored().reasoningEffort).toBeUndefined();
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();

    // 2b. Switching legacy config to orchestrator without explicit effort succeeds and clears effort.
    seedLegacy();
    const dashToOrch = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-pro-orchestrator' }),
    });
    expect(dashToOrch.status).toBe(200);
    expect(stored().model).toBe('gemini-pro-orchestrator');
    expect(stored().reasoningEffort).toBeUndefined();

    // 2c. Switching legacy config to base model without explicit effort preserves effort on disk and restores memory.
    seedLegacy();
    const dashToBase = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon' }),
    });
    expect(dashToBase.status).toBe(200);
    expect(stored()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
    expect(getBot(appId).config.reasoningEffort).toBe('high');

    // 2d. Unrelated Dashboard agent edit (same cliId + model, omitting reasoningEffort) preserves untouched legacy disk effort.
    seedLegacy();
    const dashUnrelated = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-high', turnInactivityTimeoutMs: 60000 }),
    });
    expect(dashUnrelated.status).toBe(200);
    expect(stored()).toMatchObject({
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high',
      turnInactivityTimeoutMs: 60000,
    });
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();

    // 2e. Explicitly submitting incompatible reasoningEffort via Dashboard is rejected.
    seedLegacy();
    const dashExplicitBad = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' }),
    });
    expect(dashExplicitBad.status).toBe(400);
    expect(await dashExplicitBad.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
  });
});

describe('R2 inherited-effort reconciliation on the Dashboard API', () => {
  it('reconciles a codex ultra inherited when switching to an Antigravity base model without an effort field', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-r2-crosscli-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex', model: 'gpt-5.5', reasoningEffort: 'ultra',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    // The real form omits reasoningEffort for an untouched Antigravity picker.
    const res = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon' }),
    });
    expect(res.status).toBe(200);
    expect(stored()).toMatchObject({ cliId: 'antigravity', model: 'gemini-4-neon' });
    expect(stored().reasoningEffort).toBeUndefined();
    expect(getBot(appId).config.reasoningEffort).toBeUndefined();
  });

  it('preserves an unchanged tier pair verified level when the effort field is absent', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-r2-unchanged-tier-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture', cliId: 'antigravity', model: 'gemini-4-neon-high', reasoningEffort: 'high',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    const res = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      // Same model/cli, unrelated field, effort omitted (real untouched form).
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-high', turnInactivityTimeoutMs: 60000 }),
    });
    expect(res.status).toBe(200);
    expect(stored()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high' });
  });
});

describe('R3 empty-model (CLI default) reconciliation', () => {
  async function seedTierLegacyAndServer() {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-r3-emptymodel-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture', cliId: 'antigravity', model: 'gemini-4-neon-high', reasoningEffort: 'high',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    return `http://127.0.0.1:${server.port}`;
  }

  it.each(['', undefined])('keeps recoverable effort when model is cleared (%s)', async modelValue => {
    const base = await seedTierLegacyAndServer();
    const body: Record<string, unknown> = { cliId: 'antigravity' };
    if (modelValue !== undefined) body.model = modelValue;
    const res = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    expect(stored().model).toBeUndefined();
    // CLI default model supports low/medium/high, so high is recoverable.
    expect(stored().reasoningEffort).toBe('high');
  });
});

describe('R4 cross-entry ordering and case normalization', () => {
  async function seedAgy(baseModel: string, effort?: string) {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-r4-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture', cliId: 'antigravity', model: baseModel,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    return `http://127.0.0.1:${server.port}`;
  }

  it('Dashboard case-only model rewrite keeps the restorable legacy effort', async () => {
    const base = await seedAgy('Gemini-4-Neon-High', 'high');
    const res = await originalFetch(`${base}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-high' }),
    });
    expect(res.status).toBe(200);
    expect(stored()).toMatchObject({ model: 'gemini-4-neon-high', reasoningEffort: 'high' });
  });

  it('a delayed Dashboard post-lock mirror cannot invert a concurrent /config base+high commit', async () => {
    const base = await seedAgy('gemini-4-neon', 'high');
    const realUnlink = fsp.unlink.bind(fsp);
    let releaseA: () => void = () => {};
    const aReleaseHeld = new Promise<void>(resolve => { releaseA = resolve; });
    let gateArmed = false;
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      if (!gateArmed && String(path).endsWith('.lock')) {
        gateArmed = true;
        await realUnlink(path, ...rest);
        await aReleaseHeld;
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);

    try {
      // A: Dashboard base+high -> tier (effort omitted), held after real unlock.
      const aPromise = originalFetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'antigravity', model: 'gemini-4-neon-high' }),
      });
      await vi.waitFor(() => expect(gateArmed).toBe(true));

      // B: /config tier -> base; C: /config write high.
      const modelSpec = findConfigField('model')!;
      const effortSpec = findConfigField('reasoningEffort')!;
      const b = await applyConfigField(appId, modelSpec, 'gemini-4-neon');
      expect(b.ok).toBe(true);
      const c = await applyConfigField(appId, effortSpec, 'high');
      expect(c.ok).toBe(true);
      expect(stored()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
      expect(getBot(appId).config).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });

      // Release A's delayed post-lock mirror; it must not roll memory back.
      releaseA();
      const aRes = await aPromise;
      expect(aRes.status).toBe(200);
      expect(stored()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
      expect(getBot(appId).config).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
    } finally {
      unlinkSpy.mockRestore();
      releaseA();
    }
  });
});
