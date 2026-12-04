import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as realSetTimeout } from 'node:timers/promises';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { loadCodexServiceTierCatalog, clearCodexServiceTierCatalogCache } from '../src/services/codex-service-tier-catalog.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import { modelCatalogProbeContext } from '../src/dashboard/model-catalog-request.js';
import { createDashboardExecutableResolver } from '../src/dashboard/cli-executable-resolver.js';
import { resolveCodexLaunchReasoningEffort } from '../src/services/codex-reasoning-effort.js';
import * as registry from '../src/bot-registry.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { rmwBotEntry } from '../src/services/config-store.js';
import type { BotConfig } from '../src/bot-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

const catalog = (slug: string, efforts?: string[]) => JSON.stringify({ models: [{
  slug, visibility: 'list', service_tiers: [{ id: 'priority' }],
  ...(efforts ? { supported_reasoning_levels: efforts.map(effort => ({ effort })) } : {}),
}] });
function appeared(path: string) {
  if (existsSync(path)) return Promise.resolve();
  return new Promise<void>(resolve => {
    const observer = watch(join(path, '..'), () => {
      if (existsSync(path)) { observer.close(); resolve(); }
    });
    if (existsSync(path)) { observer.close(); resolve(); }
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('saved launcher capability adversarial probes', () => {
  let dir: string, server: IpcServerHandle | undefined;
  const appId = 'launcher-capabilities-adversarial';
  function executable(name: string, body: string) {
    const path = join(dir, name);
    writeFileSync(path, '#!/bin/sh\n' + body);
    chmodSync(path, 0o755);
    return path;
  }
  function echoCatalog(name = 'custom launcher') {
    return executable(name, 'printf \'<%s>\\n\' "$@" >> "$TRACE_FILE"\nprintf \'%s\\n\' "$PROVIDER_SCOPE" "$CJADK_INTERACTIVE" > "$TRACE_ENV"\nprintf \'%s\\n\' "$PROBE_BODY"\n');
  }
  function env(body = catalog('custom-model', ['low', 'high'])): NodeJS.ProcessEnv {
    return { HOME: dir, PATH: '/usr/bin:/bin', PROVIDER_SCOPE: 'bot-account', PROBE_BODY: body,
      TRACE_FILE: join(dir, 'trace'), TRACE_ENV: join(dir, 'trace-env') };
  }
  async function choices(key: string, bot: BotConfig) {
    const context = modelCatalogProbeContext(key, bot, process.env);
    return buildModelChoicesResponse(key, {
      requireRuntimeCatalog: context.requireRuntimeCatalog,
      ...(context.wrapperCli && context.canProbe ? { capabilitiesDetector: () => loadCodexServiceTierCatalog({
        cliBin: context.runtimeExecutable!, env: context.probeEnv, wrapperCli: context.wrapperCli, model: context.model,
      }) } : {}),
      runtimeContext: context.runtimeContext, runtimeExecutable: context.runtimeExecutable,
      probeEnv: context.probeEnv, probeSettingsEnv: context.probeSettingsEnv,
      resolveExecutable: createDashboardExecutableResolver(context.probeEnv ?? process.env),
      supportsModelDiscovery: () => context.canProbe,
    });
  }
  async function setup(entry: Record<string, unknown>) {
    const path = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', path);
    writeFileSync(path, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'test', cliId: 'codex', ...entry }]));
    registry.loadBotConfigs().forEach(bot => registry.registerBot(bot));
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
  }
  const save = (body: object) => fetch(`http://127.0.0.1:${server!.port}/api/bot-agent`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'capability-adversarial-'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'global.json'));
    clearCodexServiceTierCatalogCache();
    registry.__testOnly_resetBotRegistry();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.close();
    server = undefined;
    setLarkAppId('');
    registry.__testOnly_resetBotRegistry();
    clearCodexServiceTierCatalogCache();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses literal saved argv and the bot environment, leaving the native decoy and shell expressions untouched', async () => {
    const launcher = echoCatalog();
    const native = executable('native-decoy', 'touch "$HOME/native-ran"\nprintf \'%s\\n\' "$PROBE_BODY"\n');
    const environment = env();
    const before = { ...environment };
    const marker = join(dir, 'must-not-run');
    const command = `"${launcher}" --account "work profile" '$PROVIDER_SCOPE' '$(touch ${marker})'`;
    const result = await loadCodexServiceTierCatalog({ cliBin: native, wrapperCli: command, model: 'custom-model', env: environment });
    expect(result?.map(model => model.slug)).toEqual(['custom-model']);
    expect(readFileSync(join(dir, 'trace'), 'utf8').trim().split('\n')).toEqual([
      '<--account>', '<work profile>', '<$PROVIDER_SCOPE>', `<$(touch ${marker})>`, '<--model>', '<custom-model>', '<debug>', '<models>',
    ]);
    expect(readFileSync(join(dir, 'trace-env'), 'utf8').split('\n')[0]).toBe('bot-account');
    expect(environment).toEqual(before);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(dir, 'native-ran'))).toBe(false);
  });

  it('applies the real noninteractive wrapper env without mutating the supplied environment', async () => {
    const launcher = echoCatalog('cjadk');
    const environment = env();
    const result = await loadCodexServiceTierCatalog({ cliBin: '/unrelated', wrapperCli: `"${launcher}" codex --account work`, env: environment });
    expect(result?.[0]?.slug).toBe('custom-model');
    expect(readFileSync(join(dir, 'trace-env'), 'utf8').split('\n')[1]).toBe('0');
    expect(environment).not.toHaveProperty('CJADK_INTERACTIVE');
  });

  it.each([
    ['plain banner', '[launcher] selected work account\n' + catalog('banner-model', ['high'])],
    ['malformed', '[launcher] selected work account\n{"models":'],
    ['wrong schema', '{"models":"not an array"}'],
  ])('handles %s output from the actual saved executable', async (kind, output) => {
    const launcher = echoCatalog();
    const result = await loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: `"${launcher}"`, env: env(output) });
    if (kind === 'plain banner') expect(result?.[0]?.slug).toBe('banner-model');
    else expect(result).toBeNull();
  });

  it('separates cached launcher args, selected model and environment while reusing an identical probe', async () => {
    const launcher = echoCatalog();
    const input = { cliBin: launcher, wrapperCli: `"${launcher}" --account work`, model: 'custom-model', env: env() };
    const first = await loadCodexServiceTierCatalog(input);
    expect(await loadCodexServiceTierCatalog(input)).toBe(first);
    await loadCodexServiceTierCatalog({ ...input, wrapperCli: `"${launcher}" --account personal` });
    await loadCodexServiceTierCatalog({ ...input, model: 'other-model' });
    await loadCodexServiceTierCatalog({ ...input, env: { ...input.env, PROVIDER_SCOPE: 'other-account' } });
    expect(readFileSync(join(dir, 'trace'), 'utf8').split('<debug>').length - 1).toBe(4);
  });

  it('does not borrow the saved custom command or account when a different registered launch is requested', async () => {
    const launcher = echoCatalog();
    const bot = { larkAppId: appId, cliId: 'codex', wrapperCli: `"${launcher}"`, env: env() } as BotConfig;
    await choices('cjadk-x-codex', bot);
    expect(existsSync(join(dir, 'trace'))).toBe(false);
  });

  it('fences an in-flight capability save against a human launcher environment change', async () => {
    const started = join(dir, 'started'), release = join(dir, 'release');
    const launcher = executable('waiting launcher', 'touch "$PROBE_STARTED"\nwhile [ ! -f "$PROBE_RELEASE" ]; do /bin/sleep 0.01; done\nprintf \'%s\\n\' "$PROBE_BODY"\n');
    await setup({ wrapperCli: `"${launcher}"`, model: 'custom-model', env: { ...env(), PROBE_STARTED: started, PROBE_RELEASE: release } });
    const startedPromise = appeared(started);
    const pending = save({ cliId: 'codex', model: 'custom-model', reasoningEffort: 'high' });
    await startedPromise;
    await rmwBotEntry(appId, entry => { entry.env.PROVIDER_SCOPE = 'human-account'; return { write: true, result: null }; });
    writeFileSync(release, 'go');
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'agent_probe_changed' });
    expect(registry.loadBotConfigs()[0]?.reasoningEffort).toBeUndefined();
  });

  it('keeps an unknown catalogue unconfirmed and never supplies native static models', async () => {
    const launcher = echoCatalog();
    const bot = { larkAppId: appId, cliId: 'codex', wrapperCli: `"${launcher}"`, model: 'custom-model', env: env('malformed JSON') } as BotConfig;
    expect(await choices('codex', bot)).toMatchObject({ models: [], capabilityStatus: 'unconfirmed' });
  });

  it('does not let an older in-flight environment probe overwrite the replacement environment catalogue', async () => {
    const started = join(dir, 'started'), release = join(dir, 'release');
    const launcher = executable('changing account', 'if [ "$PROVIDER_SCOPE" = old ]; then touch "$PROBE_STARTED"; while [ ! -f "$PROBE_RELEASE" ]; do /bin/sleep 0.01; done; fi\nprintf \'%s\\n\' "$PROBE_BODY"\n');
    const bot = { larkAppId: appId, cliId: 'codex', wrapperCli: `"${launcher}"`, env: { ...env(catalog('old-model', ['high'])), PROVIDER_SCOPE: 'old', PROBE_STARTED: started, PROBE_RELEASE: release } } as BotConfig;
    const startedPromise = appeared(started);
    const older = choices('codex', bot);
    await startedPromise;
    const replacement = { ...bot, env: { ...bot.env, PROVIDER_SCOPE: 'new', PROBE_BODY: catalog('new-model', ['low']) } };
    expect((await choices('codex', replacement)).models).toEqual(['new-model']);
    writeFileSync(release, 'go');
    expect((await older).models).toEqual(['old-model']);
    expect((await choices('codex', replacement)).models).toEqual(['new-model']);
  });

  it('rejects a save whose known provider config changes while capability discovery waits', async () => {
    const home = join(dir, '.codex'); mkdirSync(home);
    const configPath = join(home, 'config.toml');
    writeFileSync(configPath, 'model_provider = "old"\n');
    const started = join(dir, 'started'), release = join(dir, 'release');
    const launcher = executable('changing provider', 'provider=$(/bin/cat "$HOME/.codex/config.toml")\ncase "$provider" in *old*) body="$PROBE_OLD_BODY";; *) body="$PROBE_NEW_BODY";; esac\ntouch "$PROBE_STARTED"\nwhile [ ! -f "$PROBE_RELEASE" ]; do /bin/sleep 0.01; done\nprintf \'%s\\n\' "$body"\n');
    await setup({ wrapperCli: `"${launcher}"`, model: 'custom-model', env: { ...env(), PROBE_STARTED: started, PROBE_RELEASE: release,
      PROBE_OLD_BODY: catalog('custom-model', ['high']), PROBE_NEW_BODY: catalog('custom-model', ['low']) } });
    const startedPromise = appeared(started);
    const pending = save({ cliId: 'codex', model: 'custom-model', reasoningEffort: 'high' });
    await startedPromise;
    writeFileSync(configPath, 'model_provider = "replacement-account"\n');
    writeFileSync(release, 'go');
    const response = await pending;
    const bot = registry.getBot(appId).config;
    const next = await resolveCodexLaunchReasoningEffort({ cliId: bot.cliId, model: bot.model, effort: 'high', requireCatalog: true,
      loadCatalog: () => loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: bot.wrapperCli, model: bot.model, env: bot.env }),
    });
    expect({ status: response.status, storedEffort: registry.loadBotConfigs()[0]?.reasoningEffort, nextEffort: next.effort })
      .toEqual({ status: 409, storedEffort: undefined, nextEffort: undefined });
  });

  it('retains the saved effort with a warning while an unknown catalogue suppresses it only for launch', async () => {
    const launcher = echoCatalog();
    await setup({ wrapperCli: `"${launcher}"`, model: 'custom-model', reasoningEffort: 'high', env: env('malformed JSON') });
    const response = await save({ cliId: 'codex', model: 'custom-model', reasoningEffort: 'high' });
    expect(response.status).toBe(200);
    expect((await response.json()).availabilityWarning).toEqual(expect.any(String));
    expect(registry.loadBotConfigs()[0]?.reasoningEffort).toBe('high');
    const bot = registry.getBot(appId).config;
    const decision = await resolveCodexLaunchReasoningEffort({ cliId: 'codex', model: bot.model, effort: bot.reasoningEffort,
      requireCatalog: true, loadCatalog: () => loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: bot.wrapperCli, model: bot.model, env: bot.env }),
    });
    expect(decision).toMatchObject({ dropped: { effort: 'high', unconfirmed: true } });
    expect(decision.effort).toBeUndefined();
  });

  it('uses the configured gateway model in the same wrapper prefix as launch', async () => {
    const launcher = echoCatalog('ttadk');
    const model = 'selected-gateway-model';
    await loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: `"${launcher}" codex --account work`, model, env: env() });
    const args = readFileSync(join(dir, 'trace'), 'utf8').trim().split('\n').map(token => token.slice(1, -1));
    expect(args[args.indexOf('-m') + 1]).toBe(model);
  });

  it.each([
    { readIsolation: true },
    { codexAuthSync: 'isolated' },
    { cliRuntime: { id: 'custom', executable: '/bin/echo' }, cliPathOverride: '/bin/echo' },
  ])('rejects an incompatible saved launch before running its requested launcher: %j', async extra => {
    const launcher = echoCatalog();
    await setup({ ...extra, env: env() });
    const response = await save({ cliId: 'codex', wrapperCli: `"${launcher}"`, model: 'custom-model', reasoningEffort: 'high' });
    expect({ status: response.status, invoked: existsSync(join(dir, 'trace')) }).toEqual({ status: 400, invoked: false });
    expect(registry.loadBotConfigs()[0]?.wrapperCli).toBeUndefined();
  });

  it('does not erase a saved effort when the launcher reports models without reasoning metadata', async () => {
    const launcher = echoCatalog();
    await setup({ wrapperCli: `"${launcher}"`, model: 'custom-model', reasoningEffort: 'high', env: env(catalog('custom-model')) });
    const bot = { ...registry.getBot(appId).config, localLauncherConfigSupported: true, agentSelectionKey: 'codex' } as BotDefaultsRow;
    const body = await choices('codex', registry.getBot(appId).config);
    expect(body.capabilityStatus).toBe('confirmed');
    const models = deferred<unknown>(), saved = deferred<void>();
    const originalFetch = globalThis.fetch;
    let requestedEffort: unknown, renderer: TestRenderer.ReactTestRenderer | undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/cli-options/models')) return models.promise;
      if (String(url).includes('/api/cli-options/availability')) return { ok: true, status: 200, json: async () => ({ status: 'available' }) };
      if (String(url).endsWith('/agent')) {
        requestedEffort = JSON.parse(String(init?.body)).reasoningEffort;
        const response = await originalFetch(`http://127.0.0.1:${server!.port}/api/bot-agent`, init);
        saved.resolve();
        return response;
      }
      throw new Error(`unexpected fixture request: ${url}`);
    });
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, { bot, sessionFallback: 'codex',
          cliState: { options: [{ id: 'codex', label: 'Codex', modelChoices: [] }], ttadkModelDefault: '', ttadkModelSuggestions: [] }, patchBot: () => {},
        }));
        await Promise.resolve(); await Promise.resolve();
      });
      expect(renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value).toBe('high');
      await act(async () => {
        models.resolve({ ok: true, status: 200, json: async () => body });
        await Promise.resolve(); await Promise.resolve();
      });
      const draftEffort = renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value;
      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await saved.promise; await Promise.resolve(); await Promise.resolve();
      });
      expect({ draftEffort, requestedEffort, storedEffort: registry.loadBotConfigs()[0]?.reasoningEffort })
        .toEqual({ draftEffort: 'high', requestedEffort: 'high', storedEffort: 'high' });
    } finally {
      if (renderer) act(() => renderer!.unmount());
    }
  });

  it('bounds a TERM-resistant launcher and cleans its child process at the probe deadline', async () => {
    const parentPid = join(dir, 'parent-pid'), childPid = join(dir, 'child-pid');
    const launcher = executable('stubborn launcher', 'trap \'\' TERM\nprintf \'%s\' "$$" > "$PARENT_PID.tmp" && mv "$PARENT_PID.tmp" "$PARENT_PID"\n/bin/sleep 60 &\nprintf \'%s\' "$!" > "$CHILD_PID.tmp" && mv "$CHILD_PID.tmp" "$CHILD_PID"\nwait\n');
    let settled = false;
    const startedPromise = appeared(childPid);
    const pending = loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: `"${launcher}"`, env: { ...env(), PARENT_PID: parentPid, CHILD_PID: childPid } })
      .then(result => { settled = true; return result; });
    let parent = 0, child = 0;
    const births = new Map<number, string>();
    const alive = (pid: number) => !!births.get(pid) && readProcessStartIdentity(pid) === births.get(pid);
    const cleanup = () => {
      for (const pid of [child, parent]) {
        if (!alive(pid)) continue;
        try { process.kill(pid, 'SIGKILL'); } catch { /* fixture already exited */ }
      }
    };
    try {
      await startedPromise;
      parent = Number(readFileSync(parentPid, 'utf8')); child = Number(readFileSync(childPid, 'utf8'));
      expect(parent).toBeGreaterThan(1); expect(child).toBeGreaterThan(1);
      for (const pid of [parent, child]) {
        const birth = readProcessStartIdentity(pid);
        expect(birth).toEqual(expect.any(String));
        births.set(pid, birth!);
      }
      await realSetTimeout(8_500);
      const state = { settled, parentAlive: alive(parent), childAlive: alive(child) };
      cleanup();
      await pending;
      expect(state).toEqual({ settled: true, parentAlive: false, childAlive: false });
    } finally {
      cleanup();
    }
  });

  it('keeps a non-Codex saved reasoning effort on a custom launcher (the unconfirmed gate is Codex-only)', async () => {
    // Regression for review #4033 P2-2: the reasoning_capabilities_unconfirmed
    // gate must not fire for claude-code (or any non-Codex configurable-reasoning
    // CLI), whose static effort table still vouches for the saved level.
    const launcher = executable('claude-w', 'exit 0\n');
    const command = `"${launcher}"`;
    await setup({ cliId: 'claude-code', reasoningEffort: 'high' });
    const response = await save({
      cliId: 'claude-code', replaceCliSelection: true, wrapperCli: command,
      model: '', reasoningEffort: 'high',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, cliId: 'claude-code', wrapperCli: command, reasoningEffort: 'high' });
    const stored = registry.loadBotConfigs()[0]!;
    expect(stored.cliId).toBe('claude-code');
    expect(stored.wrapperCli).toBe(command);
    expect(stored.reasoningEffort).toBe('high');
  });

  it('still rejects a changed Codex effort when the launcher catalogue cannot confirm it', async () => {
    const launcher = executable('bad-catalog', 'printf \'%s\\n\' "not-a-catalog-json"\n');
    await setup({ cliId: 'codex' });
    const response = await save({
      cliId: 'codex', replaceCliSelection: true, wrapperCli: `"${launcher}"`,
      model: 'custom-model', reasoningEffort: 'high',
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ error: 'reasoning_capabilities_unconfirmed' });
    expect(registry.loadBotConfigs()[0]?.reasoningEffort).toBeUndefined();
  });

  it('allows editing wrapperCli on an existing custom Codex launcher when the saved effort is unchanged and the probe is unconfirmed', async () => {
    const launcher = echoCatalog();
    const oldCommand = `"${launcher}" -c model=gpt-6.1-sol -c model_provider=llmgw`;
    const newCommand = `"${launcher}" -c model_provider=llmgw`;
    await setup({ wrapperCli: oldCommand, model: 'gemini-4-carbon', reasoningEffort: 'high', env: env('malformed JSON') });
    const response = await save({
      cliId: 'codex', wrapperCli: newCommand, model: 'gemini-4-carbon', reasoningEffort: 'high',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, wrapperCli: newCommand, model: 'gemini-4-carbon', reasoningEffort: 'high' });
    expect(body.availabilityWarning).toEqual(expect.any(String));
    const stored = registry.loadBotConfigs()[0]!;
    expect(stored.wrapperCli).toBe(newCommand);
    expect(stored.reasoningEffort).toBe('high');
    const decision = await resolveCodexLaunchReasoningEffort({
      cliId: 'codex', model: stored.model, effort: stored.reasoningEffort, requireCatalog: true,
      loadCatalog: () => loadCodexServiceTierCatalog({ cliBin: launcher, wrapperCli: stored.wrapperCli, model: stored.model, env: stored.env }),
    });
    expect(decision).toMatchObject({ dropped: { effort: 'high', unconfirmed: true } });
    expect(decision.effort).toBeUndefined();
  });

  it('still rejects editing wrapperCli when the live catalogue confirms the model and refutes the saved effort', async () => {
    const launcher = echoCatalog();
    const oldCommand = `"${launcher}" -c model=gpt-6.1-sol -c model_provider=llmgw`;
    const newCommand = `"${launcher}" -c model_provider=llmgw`;
    await setup({
      wrapperCli: oldCommand, model: 'gemini-4-carbon', reasoningEffort: 'xhigh',
      env: env(catalog('gemini-4-carbon', ['low', 'medium', 'high'])),
    });
    const response = await save({
      cliId: 'codex', wrapperCli: newCommand, model: 'gemini-4-carbon', reasoningEffort: 'xhigh',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
    expect(registry.loadBotConfigs()[0]?.wrapperCli).toBe(oldCommand);
  });

  it('still rejects changing the saved effort on an existing custom Codex launcher when unconfirmed', async () => {
    const launcher = echoCatalog();
    const oldCommand = `"${launcher}" -c model=gpt-6.1-sol`;
    const newCommand = `"${launcher}" -c model_provider=llmgw`;
    await setup({ wrapperCli: oldCommand, model: 'gemini-4-carbon', reasoningEffort: 'high', env: env('malformed JSON') });
    const response = await save({
      cliId: 'codex', wrapperCli: newCommand, model: 'gemini-4-carbon', reasoningEffort: 'xhigh',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'reasoning_capabilities_unconfirmed' });
    expect(registry.loadBotConfigs()[0]?.wrapperCli).toBe(oldCommand);
  });

  it('does not emit the retained-effort warning when the save clears or lacks a reasoning effort', async () => {
    const launcher = echoCatalog();
    const command = `"${launcher}" -c model_provider=llmgw`;
    await setup({ wrapperCli: command, model: 'gemini-4-carbon', env: env('malformed JSON') });
    const response = await save({ cliId: 'codex', wrapperCli: command, model: 'gemini-4-carbon', reasoningEffort: '' });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, wrapperCli: command, model: 'gemini-4-carbon' });
    expect(String(body.availabilityWarning ?? '')).not.toContain('思考强度');
    expect(registry.loadBotConfigs()[0]?.reasoningEffort).toBeUndefined();
  });

  it('shows an explicit not-saved error for reasoning_capabilities_unconfirmed and clears launcherTouched after saving normalized whitespace', async () => {
    const launcher = echoCatalog();
    const command = `"${launcher}" -c model_provider=llmgw`;
    await setup({ wrapperCli: command, model: 'gemini-4-carbon', reasoningEffort: 'high', env: env(catalog('gemini-4-carbon', ['low', 'medium', 'high'])) });
    const bot = { ...registry.getBot(appId).config, localLauncherConfigSupported: true, agentSelectionKey: 'codex' } as BotDefaultsRow;
    let mode: 'reject' | 'save' = 'reject';
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static', capabilityStatus: 'unconfirmed' }) };
      }
      if (String(url).includes('/api/cli-options/availability')) {
        return { ok: true, status: 200, json: async () => ({ status: 'available' }) };
      }
      if (String(url).endsWith('/agent')) {
        if (mode === 'reject') {
          return { ok: false, status: 400, json: async () => ({ ok: false, error: 'reasoning_capabilities_unconfirmed' }) };
        }
        return {
          ok: true, status: 200,
          json: async () => ({ ok: true, cliId: 'codex', wrapperCli: command, model: 'gemini-4-carbon', reasoningEffort: 'high', selectionKey: 'codex' }),
        };
      }
      throw new Error(`unexpected fixture request: ${url}`);
    });
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot, sessionFallback: 'codex',
          cliState: { options: [{ id: 'codex', label: 'Codex', modelChoices: [] }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
          patchBot: () => {},
        }));
        await Promise.resolve(); await Promise.resolve();
      });
      await act(async () => {
        renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.onChange({
          currentTarget: { value: `  ${command}  ` },
        });
      });
      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve(); await Promise.resolve();
      });
      const errorText = String(renderer!.root.findByProps({ 'data-agent-status': '' }).children.join(''));
      expect(errorText).toMatch(/Not saved|未保存/);

      mode = 'save';
      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve(); await Promise.resolve();
      });
      expect(renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.value).toBe(command);
      const capabilityHint = String(renderer!.root.findByProps({ 'data-launcher-capability-status': '' }).children.join(''));
      expect(capabilityHint).not.toMatch(/Save the launcher command before|先保存本地启动命令/);
    } finally {
      if (renderer) act(() => renderer!.unmount());
    }
  });

  it('does not let the previous launcher catalogue clear the retained effort after a launcher+model save', async () => {
    // R2 P1 regression: the old launcher's confirmed catalogue may list the newly
    // selected model with fewer levels (new-model only ['low']) while the new
    // launcher's probe is still unconfirmed. After a successful save the client
    // resets launcherTouched; the stale catalogue must be invalidated in the same
    // batch so the auto-clear effect cannot wipe the retained 'high' before the
    // replacement catalogue answers — otherwise a second save persists ''.
    const oldCommand = '" /tmp/pr4518-stale-old" -c model_provider=oldgw';
    const newCommand = '" /tmp/pr4518-stale-new" -c model_provider=newgw';
    const oldCatalog = {
      models: ['old-model', 'new-model'], source: 'live', capabilityStatus: 'confirmed',
      reasoningEffortsByModel: { 'old-model': ['low', 'medium', 'high'], 'new-model': ['low'] },
      modelCapabilities: [{ slug: 'old-model', serviceTiers: [] }, { slug: 'new-model', serviceTiers: [] }],
    };
    const newUnconfirmed = { models: [], source: 'static', capabilityStatus: 'unconfirmed' };
    const agentRequests: Record<string, unknown>[] = [];
    let modelsCalls = 0;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (u.includes('/api/cli-options/models')) {
        modelsCalls++;
        return json(modelsCalls === 1 ? oldCatalog : newUnconfirmed);
      }
      if (u.includes('/api/cli-options/availability')) return json({ status: 'available' });
      if (u.endsWith('/agent')) {
        agentRequests.push(JSON.parse(String(init?.body ?? '{}')));
        return json({
          ok: true, cliId: 'codex', wrapperCli: newCommand, model: 'new-model',
          reasoningEffort: 'high', selectionKey: 'codex', availabilityWarning: 'warn',
        });
      }
      throw new Error(`unexpected fixture request: ${u}`);
    });
    const initialBot = {
      larkAppId: appId, botName: 'Stale catalog', cliId: 'codex',
      wrapperCli: oldCommand, model: 'old-model', reasoningEffort: 'high',
      localLauncherConfigSupported: true, agentSelectionKey: 'codex',
    } as BotDefaultsRow;
    function Harness() {
      const [bot, setBot] = React.useState<BotDefaultsRow>(initialBot);
      return React.createElement(BotAgentSection, {
        bot, sessionFallback: 'codex',
        cliState: { options: [{ id: 'codex', label: 'Codex', modelChoices: [] }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: (_id: string, patch: Partial<BotDefaultsRow>) => setBot(current => ({ ...current, ...patch })),
      });
    }
    const flush = async (ticks = 16) => {
      for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    };
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(Harness));
        await flush();
      });
      const effortValue = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value as string;
      expect(effortValue()).toBe('high');

      await act(async () => {
        renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.onChange({
          currentTarget: { value: newCommand },
        });
        await flush();
      });
      await act(async () => {
        renderer!.root.findAllByProps({ dataInput: 'agentModel' }).pop()!.props.onChange('new-model');
        await flush();
      });
      expect(effortValue()).toBe('high');

      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await flush(24);
      });
      // The stale old catalogue lists new-model only ['low']; without invalidation
      // this draft is cleared to '' in the same effect flush as the save reset.
      expect(effortValue()).toBe('high');

      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await flush(24);
      });
      expect(agentRequests.map(request => request.reasoningEffort)).toEqual(['high', 'high']);
    } finally {
      if (renderer) act(() => renderer!.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('ignores an in-flight previous-launcher catalogue response that lands after a save invalidation', async () => {
    // R3 P1 regression: clearing detectedModels on save is not enough when the
    // old catalogue request is still in flight. Its response can resolve in the
    // window after patchBot but before the passive effect cleanup marks the old
    // closure stale, write the confirmed old catalogue back and re-arm the clear
    // effect, wiping the retained effort so a second save persists ''. A
    // generation ref invalidated synchronously in the save batch must reject the
    // stale response in both .then and .finally.
    const oldCommand = '" /tmp/pr4518-r3-stale-old" -c model_provider=oldgw';
    const newCommand = '" /tmp/pr4518-r3-stale-new" -c model_provider=newgw';
    const oldCatalogBody = {
      models: ['old-model', 'new-model'], source: 'live', capabilityStatus: 'confirmed',
      reasoningEffortsByModel: { 'old-model': ['low', 'medium', 'high'], 'new-model': ['low'] },
      modelCapabilities: [{ slug: 'old-model', serviceTiers: [] }, { slug: 'new-model', serviceTiers: [] }],
    };
    const newUnconfirmedBody = { models: [], source: 'static', capabilityStatus: 'unconfirmed' };
    const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const microFlush = async (n = 10) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
    const macroFlush = async (n = 12) => {
      for (let i = 0; i < n; i++) { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); }
    };
    const agentRequests: Record<string, unknown>[] = [];
    const modelDeferreds: Array<ReturnType<typeof deferred<unknown>>> = [];
    let modelsCalls = 0;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/cli-options/models')) {
        modelsCalls++;
        const pending = deferred<unknown>();
        modelDeferreds.push(pending);
        // The probe triggered by the second save settles immediately; the first
        // (old launcher) and first post-save probes stay controlled below.
        if (modelsCalls >= 3) pending.resolve(jsonResponse(newUnconfirmedBody));
        return pending.promise;
      }
      if (u.includes('/api/cli-options/availability')) return jsonResponse({ status: 'available' });
      if (u.endsWith('/agent')) {
        agentRequests.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonResponse({
          ok: true, cliId: 'codex', wrapperCli: newCommand, model: 'new-model',
          reasoningEffort: 'high', selectionKey: 'codex', availabilityWarning: 'warn',
        });
      }
      throw new Error(`unexpected fixture request: ${u}`);
    });
    const initialBot = {
      larkAppId: appId, botName: 'R3 stale in-flight', cliId: 'codex',
      wrapperCli: oldCommand, model: 'old-model', reasoningEffort: 'high',
      localLauncherConfigSupported: true, agentSelectionKey: 'codex',
    } as BotDefaultsRow;
    function Harness() {
      const [bot, setBot] = React.useState<BotDefaultsRow>(initialBot);
      return React.createElement(BotAgentSection, {
        bot, sessionFallback: 'codex',
        cliState: { options: [{ id: 'codex', label: 'Codex', modelChoices: [] }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: (_id: string, patch: Partial<BotDefaultsRow>) => setBot(current => ({ ...current, ...patch })),
      });
    }
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(Harness));
        await macroFlush();
      });
      const effortValue = () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value as string;
      expect(effortValue()).toBe('high');

      await act(async () => {
        renderer!.root.findByProps({ 'data-input': 'agentLauncherCommand' }).props.onChange({
          currentTarget: { value: newCommand },
        });
        await macroFlush();
        renderer!.root.findAllByProps({ dataInput: 'agentModel' }).pop()!.props.onChange('new-model');
        await macroFlush();
      });

      // First save; release the OLD in-flight catalogue inside the save flush,
      // in the window where its closure is not yet invalidated by cleanup.
      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await microFlush(10);
        modelDeferreds[0]!.resolve(jsonResponse(oldCatalogBody));
        await microFlush(10);
        await macroFlush(20);
      });
      expect(effortValue()).toBe('high');

      // Second save must still send the retained effort, not the wiped empty draft.
      await act(async () => {
        renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await macroFlush(20);
      });
      expect(agentRequests.map(request => request.reasoningEffort)).toEqual(['high', 'high']);

      // Let the first post-save replacement probe settle; it must not resurrect
      // the old catalogue either.
      modelDeferreds[1]?.resolve(jsonResponse(newUnconfirmedBody));
      await act(async () => { await macroFlush(10); });
      expect(effortValue()).toBe('high');
      expect(modelsCalls).toBeGreaterThanOrEqual(3);
    } finally {
      if (renderer) act(() => renderer!.unmount());
      vi.unstubAllGlobals();
    }
  });
});
