import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import * as registry from '../src/bot-registry.js';
import * as saveProbe from '../src/dashboard/agent-save-probe.js';
import * as sessionManager from '../src/core/session-manager.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { rmwBotEntry } from '../src/services/config-store.js';
import { withBotTurnAdmission, __testOnly_resetBotTurnMutationGates } from '../src/core/bot-turn-mutation-gate.js';
import { buildWrappedLaunch, CLI_SELECT_OPTIONS, parseWrapperCli } from '../src/setup/cli-selection.js';
import { validateCliLaunchModeConfig } from '../src/core/cli-launch-mode.js';
import { resolveEffectiveCliId } from '../src/adapters/cli/registry.js';
import { antigravityTransport } from '../src/services/antigravity-transport.js';
import { botInjectedEnv } from '../src/core/env-policy.js';
import { normalizeBackendType } from '../src/core/backend-type.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import type { BotConfig } from '../src/bot-registry.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('local launcher adversarial persistence', () => {
  const appId = 'local-launcher-adversarial';
  let dir: string, configPath: string;
  let server: IpcServerHandle | undefined;
  const disk = () => JSON.parse(readFileSync(configPath, 'utf8'))[0] as BotConfig;
  const live = () => registry.getBot(appId).config;
  const save = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${server!.port}/api/bot-agent`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  function launcher(name: string) {
    const path = join(dir, name);
    writeFileSync(path, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
    chmodSync(path, 0o755);
    return `"${path}"`;
  }
  async function setup(extra: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'test', cliId: 'codex', ...extra }]));
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    setLarkAppId(appId);
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
  }
  function pauseNextProbe() {
    const entered = deferred<saveProbe.AgentSaveProbePlan>();
    const release = deferred<void>();
    const original = saveProbe.probeAgentSaveAvailability;
    vi.spyOn(saveProbe, 'probeAgentSaveAvailability').mockImplementationOnce(async plan => {
      entered.resolve(plan);
      await release.promise;
      return original(plan);
    });
    return { entered, release };
  }
  async function nextLaunch() {
    return withBotTurnAdmission(appId, () => buildWrappedLaunch(live().wrapperCli!, ['--resume', 'next-session']));
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'launcher-adversarial-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'global.json'));
    registry.__testOnly_resetBotRegistry();
    __testOnly_resetBotTurnMutationGates();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.close();
    server = undefined;
    setLarkAppId('');
    registry.__testOnly_resetBotRegistry();
    __testOnly_resetBotTurnMutationGates();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects an old-client save after a human changes the preserved launcher while its probe waits', async () => {
    const old = launcher('old launcher'), changed = launcher('human launcher');
    await setup({ wrapperCli: old });
    const probe = pauseNextProbe();
    const pending = save({ cliId: 'codex', model: 'stale-model' });
    await probe.entered.promise;
    await rmwBotEntry(appId, entry => { entry.wrapperCli = changed; return { write: true, result: null }; });
    probe.release.resolve();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'agent_probe_changed' });
    expect(disk().wrapperCli).toBe(changed);
    expect(disk().model).toBeUndefined();
  });

  it('does not overwrite a human launcher change with an older explicit launcher save', async () => {
    const old = launcher('old launcher'), requested = launcher('requested launcher'), changed = launcher('human launcher');
    await setup({ wrapperCli: old });
    const probe = pauseNextProbe();
    const pending = save({ cliId: 'codex', wrapperCli: requested, model: 'stale-model' });
    await probe.entered.promise;
    await rmwBotEntry(appId, entry => { entry.wrapperCli = changed; return { write: true, result: null }; });
    probe.release.resolve();
    const response = await pending;
    expect({ status: response.status, diskWrapper: disk().wrapperCli, model: disk().model })
      .toEqual({ status: 409, diskWrapper: changed, model: undefined });
  });

  it('keeps the newer save when an earlier explicit launcher probe finishes later', async () => {
    const old = launcher('old launcher'), first = launcher('first launcher'), second = launcher('second launcher');
    await setup({ wrapperCli: old });
    const probe = pauseNextProbe();
    const earlier = save({ cliId: 'codex', wrapperCli: first });
    await probe.entered.promise;
    const later = await save({ cliId: 'codex', wrapperCli: second });
    expect(later.status).toBe(200);
    expect(disk().wrapperCli).toBe(second);
    expect((await nextLaunch()).bin).toBe(join(dir, 'second launcher'));
    probe.release.resolve();
    const response = await earlier;
    expect({ status: response.status, diskWrapper: disk().wrapperCli, launchBin: (await nextLaunch()).bin })
      .toEqual({ status: 409, diskWrapper: second, launchBin: join(dir, 'second launcher') });
  });

  it('retains persistence and the next launch after a response-tail failure, and an identical retry is safe', async () => {
    const old = launcher('old launcher'), requested = launcher('requested launcher');
    await setup({ wrapperCli: old });
    vi.spyOn(sessionManager, 'closeCliMismatchedSessionsForBot').mockRejectedValueOnce(new Error('injected response-tail failure'));
    const response = await save({ cliId: 'codex', wrapperCli: requested });
    expect(response.status).toBe(500);
    expect(disk().wrapperCli).toBe(requested);
    expect(live().wrapperCli).toBe(requested);
    expect((await nextLaunch()).bin).toBe(join(dir, 'requested launcher'));
    expect(registry.loadBotConfigs()[0]?.wrapperCli).toBe(requested);
    expect((await save({ cliId: 'codex', wrapperCli: requested })).status).toBe(200);
    expect(disk().wrapperCli).toBe(requested);
  });

  it('holds the next launch until the committed save finishes its live session work', async () => {
    const old = launcher('old launcher'), requested = launcher('requested launcher');
    await setup({ wrapperCli: old });
    const entered = deferred<void>(), release = deferred<void>();
    const original = sessionManager.closeCliMismatchedSessionsForBot;
    vi.spyOn(sessionManager, 'closeCliMismatchedSessionsForBot').mockImplementationOnce(async app => {
      entered.resolve();
      await release.promise;
      return original(app);
    });
    const saving = save({ cliId: 'codex', wrapperCli: requested });
    await entered.promise;
    expect(disk().wrapperCli).toBe(requested);
    let admitted = false;
    const launch = nextLaunch().then(result => { admitted = true; return result; });
    await Promise.resolve();
    const admittedBeforeRelease = admitted;
    release.resolve();
    expect((await saving).status).toBe(200);
    expect((await launch).bin).toBe(join(dir, 'requested launcher'));
    expect(admittedBeforeRelease).toBe(false);
  });

  it('recovers a committed launcher after a hot mirror exception by cold load and an identical retry', async () => {
    const old = launcher('old launcher'), requested = launcher('requested launcher');
    await setup({ wrapperCli: old });
    const bot = live();
    let value = bot.wrapperCli;
    let reject = true;
    Object.defineProperty(bot, 'wrapperCli', { configurable: true, enumerable: true,
      get: () => value,
      set: next => { if (reject) { reject = false; throw new Error('injected hot mirror failure'); } value = next; },
    });
    const response = await save({ cliId: 'codex', wrapperCli: requested });
    expect(response.status).toBe(500);
    expect(disk().wrapperCli).toBe(requested);
    expect(registry.loadBotConfigs()[0]?.wrapperCli).toBe(requested);
    expect((await save({ cliId: 'codex', wrapperCli: requested })).status).toBe(200);
    expect((await nextLaunch()).bin).toBe(join(dir, 'requested launcher'));
  });

  it.each([
    [{ cliRuntime: { id: 'custom', executable: '/bin/echo' }, cliPathOverride: '/bin/echo' }, 'runtime_wrapper_conflict'],
    [{ readIsolation: true }, 'wrapper_read_isolation_conflict'],
    [{ codexAuthSync: 'isolated' }, 'wrapper_isolated_auth_conflict'],
  ])('rejects a launcher conflict without altering persistence: %j', async (extra, error) => {
    await setup(extra);
    const before = readFileSync(configPath, 'utf8');
    const response = await save({ cliId: 'codex', wrapperCli: launcher('requested launcher') });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('preserves the simple argv of every registered legacy wrapper', async () => {
    for (const option of CLI_SELECT_OPTIONS.filter(option => option.wrapperCli)) {
      const tokens = option.wrapperCli!.trim().split(/\s+/);
      expect(parseWrapperCli(option.wrapperCli!)).toEqual(tokens);
    }
  });

  it('rejects an ACP transport launcher before saving a launch the real worker refuses', async () => {
    await setup({ cliId: 'antigravity', env: { AGY_BOTMUX_TRANSPORT: 'acp' } });
    const command = launcher('acp launcher');
    const response = await save({ cliId: 'antigravity', wrapperCli: command });
    const noop = () => {};
    const body = loadWorkerFunction<(cfg: unknown) => Promise<void>>('spawnCliBody', {
      followBotTraeHome: noop,
      protectedHttpEgressCliSupportError: () => undefined,
      protectedMcpRedactedEnvKeys: () => [],
      codexRpcEngine: null,
      networkPolicySupportError: () => undefined,
      networkProxyLaunchError: async () => undefined,
      cliSpawnGeneration: 0,
      resetCodexModelMigrationState: noop,
      backgroundTaskTracker: { reset: noop },
      dirname, join, homedir, tmpdir,
      ensureSessionTempDir: () => dir,
      pinSessionMcpGatewaySocketRoot: noop,
      applySessionTempEnv: noop,
      submitFailureChains: new Map(), inputDeliveryEvidence: new Map(), queuedActivationReceipts: new Map(),
      forceClearSessionRenameInFlight: noop,
      shouldEnableProgramStatus: () => false,
      cliAdapter: null, retiredTurnIds: new Set(),
      lstatSync: () => { throw new Error('absent'); },
      deviceCredentialIsolationMarkerPath: () => join(dir, 'fenced-marker'),
      DEVICE_AUTHORITY_DIRECTORY: 'device', DEVICE_CREDENTIAL_FILE: 'credential',
      protectedMcpHomePaths: () => [], credentialIsolationRequired: () => false,
      inflightInputs: { takeCarryOver: () => [] },
      validateCliLaunchModeConfig, resolveEffectiveCliId, antigravityTransport, botInjectedEnv, normalizeBackendType,
    });
    const cfg = { ...live(), sessionId: 'transport-refusal', backendType: 'tmux', wrapperCli: command };
    await expect(body(cfg))
      .rejects.toThrow('Antigravity ACP does not support wrapperCli');
    await expect(body({ ...cfg, triggerEnv: { PROVIDER_API_KEY: 'request-key' } }))
      .rejects.toThrow('Antigravity ACP does not support wrapperCli');
    await expect(body({ ...cfg, triggerEnv: { __OWNER_OPEN_ID: 'ou_forged' } }))
      .rejects.toThrow('Trigger environment overrides conflict with the model environment policy');
    expect({ status: response.status, storedLauncher: disk().wrapperCli })
      .toEqual({ status: 400, storedLauncher: undefined });
  });

  it('keeps literal TOML quotes in an existing saved launcher without rewriting its config', async () => {
    launcher('legacy-launcher');
    const command = join(dir, 'legacy-launcher') + ' -c model_provider="llmgw"';
    await setup({ wrapperCli: command });
    const loaded = registry.loadBotConfigs()[0]!;
    const launch = buildWrappedLaunch(loaded.wrapperCli!, ['--resume', 'session']);
    const result = await promisify(execFile)(launch.bin, launch.args);
    expect(result.stdout.trim().split('\n')).toEqual(['-c', 'model_provider="llmgw"', '--resume', 'session']);
    expect(disk().wrapperCli).toBe(command);
  });

  it('keeps TOML backslash escapes in an existing saved launcher', async () => {
    launcher('legacy-escapes');
    const configArg = String.raw`shell_environment_policy.set.CACHE_DIR="C:\\work\\cache"`;
    const command = join(dir, 'legacy-escapes') + ' -c ' + configArg;
    await setup({ wrapperCli: command });
    const launch = buildWrappedLaunch(registry.loadBotConfigs()[0]!.wrapperCli!, ['--resume', 'session']);
    const result = await promisify(execFile)(launch.bin, launch.args);
    expect(result.stdout.trim().split('\n')).toEqual(['-c', configArg, '--resume', 'session']);
    expect(disk().wrapperCli).toBe(command);
  });
});
