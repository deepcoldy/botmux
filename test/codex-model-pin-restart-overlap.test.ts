import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';

let dataDir: string;
const bot = vi.hoisted(() => ({ config: { cliId: 'codex', model: 'A' } as any }));
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config,
    session: { ...actual.config.session, get dataDir() { return dataDir; } },
  } };
});
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal() as object, getBot: () => bot,
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import * as store from '../src/services/session-store.js';
import {
  confirmCodexModelPinApplication, readCodexModelSettingsCursor, recordCodexModelLaunch, spawnWithCodexModelLaunch,
} from '../src/services/codex-model-selection.js';
import {
  __testOnly_resetRestartCoordinator, latestModelForRespawn, requestSessionRestart,
  initWorkerPool, setActiveSessionsRegistry, __testOnly_setupWorkerHandlers, writeSessionModelPin,
} from '../src/core/worker-pool.js';
import { activeSessionKey } from '../src/core/types.js';
import { applyWorkerLaunchModel, takeCodexModelPinApply } from '../src/core/worker-launch-model.js';
import { classifyRestartTeardown } from '../src/adapters/backend/destroy-result.js';
import { isRemoteBackendType } from '../src/core/persistent-backend.js';
import { decideRestartFollowup, restartLaunchSettings } from '../src/core/restart-followup-policy.js';
import { restartSpendsFreshBudget } from '../src/core/restart-fresh-budget.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { readPersistedSessionRows } from './helpers/session-store-disk.js';

const t0 = Date.parse('2026-11-04T10:00:00.000Z');
const appId = 'model-pin-restart-tests';
const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
let path: string;
let home: string;
let fixture: string;
function settings(model: string, ms: number) {
  return JSON.stringify({ timestamp: new Date(t0 + ms).toISOString(), type: 'event_msg',
    payload: { type: 'thread_settings_applied', thread_id: sid, thread_settings: { model } } }) + '\n';
}
function now(ms: number) { vi.setSystemTime(t0 + ms); }
function subject() {
  const session = store.createSession('oc-model', 'om-model', 'model settings');
  Object.assign(session, { cliId: 'codex', cliSessionId: sid, backendType: 'pty', model: 'A',
    cliInstanceBinding: { version: 1, source: 'legacy', codexHome: home,
      cliId: 'codex', instanceId: null, authMode: 'global' } });
  recordCodexModelLaunch(session, 'A');
  store.updateSession(session);
  const worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(),
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = { session, larkAppId: appId, chatId: 'oc-model', workingDir: fixture,
    hasHistory: true, workerReady: true, cliReady: true,
    worker, displayMode: 'hidden', initConfig: { model: 'A', cliId: 'codex', backendType: 'pty' } } as any;
  initWorkerPool({ sessionReply: vi.fn(async () => 'om-reply'),
    getSessionWorkingDir: () => fixture, getActiveCount: () => 1, closeSession: vi.fn() } as any);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  __testOnly_setupWorkerHandlers(ds, worker);
  return ds;
}
function observer() { return { source: 'card' as const, notify: vi.fn(async () => {}) }; }
async function message(ds: any, value: unknown) {
  await (ds.worker.listeners('message')[0] as (msg: unknown) => Promise<void>)(value);
}
function nativeViewerSpawn(ds: any, model: string, boundary?: { startedAtMs: number; settingsCursor?: NonNullable<ReturnType<typeof readCodexModelSettingsCursor>>['cursor'] }) {
  // The real worker creates its durable launch receipt after engageCodexRpc has
  // resumed the native thread and applied its requested settings.
  spawnWithCodexModelLaunch({ dataDir, sessionId: ds.session.sessionId,
    launch: { model, startedAtMs: boundary?.startedAtMs ?? Date.now(), nativeSessionId: sid,
      settingsCursor: boundary?.settingsCursor ?? readCodexModelSettingsCursor(path)?.cursor },
    spawn: vi.fn(), reattached: () => false, publish: () => {},
  });
}
function pin(model: string) {
  return { model, source: 'card' as const, setBy: 'owner', setAt: new Date().toISOString() };
}

beforeEach(() => {
  vi.useFakeTimers(); now(0);
  fixture = mkdtempSync(join(tmpdir(), 'botmux-pin-review-'));
  dataDir = join(fixture, 'store'); home = join(fixture, 'codex');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  path = join(home, 'sessions', `rollout-2026-11-04T10-00-00-${sid}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n');
  bot.config = { cliId: 'codex', model: 'A' };
  store.__testOnly_setBeforeRowPersist(undefined); store.init(appId);
  __testOnly_resetRestartCoordinator(); setActiveSessionsRegistry(undefined);
});
afterEach(() => {
  store.__testOnly_setBeforeRowPersist(undefined); store.init('pin-review-detached');
  __testOnly_resetRestartCoordinator(); setActiveSessionsRegistry(undefined);
  vi.useRealTimers(); rmSync(fixture, { recursive: true, force: true });
});

describe('Codex model pin restart overlaps', () => {
  it('retains a native manual selection between update ACK and prompt-ready receipt', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10) + settings('B', 100));
    now(200); expect(latestModelForRespawn(ds)).toBe('B');
    writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    expect(ds.worker.send.mock.calls.at(-1)[0].codexModelPinApply.model).toBe('C');
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220)); // settings/update ACK
    now(230); nativeViewerSpawn(ds, 'C', boundary);
    now(240); appendFileSync(path, settings('D', 240)); // user intervenes on native surface
    now(250); await message(ds, { type: 'restart_result', attemptId: request!.attemptId,
      status: 'succeeded', appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } });
    now(300); expect(latestModelForRespawn(ds)).toBe('D');
  });

  it('does not revive the pre-pin native override after update ACK then restart timeout and daemon crash', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10) + settings('B', 100));
    now(200); expect(latestModelForRespawn(ds)).toBe('B');
    writeSessionModelPin(ds, pin('C'));
    now(210); requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220)); // durable native change
    now(230); nativeViewerSpawn(ds, 'C', boundary); // durable physical-spawn receipt
    await vi.advanceTimersByTimeAsync(40_001); // readiness timeout; no successful receipt
    store.init(appId); ds.session = store.getSession(ds.session.sessionId);
    __testOnly_resetRestartCoordinator();
    now(41_000); expect(latestModelForRespawn(ds)).toBe('C');
  });

  it('rejects a stale successful application after the saved pin is manually replaced', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200); writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    // A separate writer may change the durable pin while this daemon waits.
    now(220); ds.session.modelPin = pin('D'); store.updateSession(ds.session, { modelPinWrite: true });
    const prior = structuredClone(ds.session.codexModelSelection);
    now(230); await message(ds, { type: 'restart_result', attemptId: request!.attemptId,
      status: 'succeeded', appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid } });
    expect(ds.session.modelPin.model).toBe('D');
    expect(ds.session.codexModelSelection).toEqual(prior);
  });

  it('binds a pin confirmation to the exact pin generation when the same model is re-pinned', () => {
    // Clicking the same model again saves a new pin generation (new setAt).
    // A late receipt for the previous generation must not settle the new pin.
    const session: any = {
      cliId: 'codex', cliSessionId: sid, model: 'A',
      modelPin: { model: 'C', setAt: 'pin-generation-2' },
      codexModelSelection: {
        nativeSessionId: sid, launchModel: 'C', launchStartedAtMs: 500,
        observedModel: 'C', launchModelObserved: true, appliedPinSetAt: 'pin-generation-2',
      },
    };
    const before = structuredClone(session.codexModelSelection);
    const accepted = confirmCodexModelPinApplication(session, {
      model: 'C', reasoningEffort: null, setAt: 'pin-generation-1', nativeSessionId: sid, startedAtMs: 300,
    });
    expect(accepted).toBe(false);
    expect(session.codexModelSelection).toEqual(before);
  });

  it('persists the confirmed pin checkpoint so a daemon reload keeps the pin generation marker', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200);
    writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210);
    const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220);
    appendFileSync(path, settings('C', 220)); // settings/update ACK
    now(250);
    await message(ds, { type: 'restart_result', attemptId: request!.attemptId,
      status: 'succeeded', appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } });
    // The checkpoint is persisted by the restart_result handler, independent of
    // the in-memory coordinator attempt; a daemon reload must read it back.
    store.init(appId);
    const reloaded = store.getSession(ds.session.sessionId);
    expect(reloaded.codexModelSelection?.appliedPinSetAt).toBe(selected.setAt);
    expect(reloaded.codexModelSelection?.launchModel).toBe('C');
  });

  it('preserves a later manual model through duplicate and late old restart receipts', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200); writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220));
    now(230); nativeViewerSpawn(ds, 'C', boundary);
    const receipt = { type: 'restart_result', attemptId: request!.attemptId, status: 'succeeded',
      appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } };
    now(250); await message(ds, receipt);
    now(260); appendFileSync(path, settings('D', 260));
    now(300); expect(latestModelForRespawn(ds)).toBe('D');
    now(310); await message(ds, receipt);
    now(320); expect(latestModelForRespawn(ds)).toBe('D');
    now(330); const ordinary = requestSessionRestart(ds, observer());
    expect(ds.worker.send.mock.calls.at(-1)[0]).toMatchObject({ model: 'D', codexModelPinApply: null });
    now(340); await message(ds, receipt); // old success while next attempt is active
    now(350); await message(ds, { type: 'restart_result', attemptId: ordinary!.attemptId, status: 'succeeded' });
    now(360); expect(latestModelForRespawn(ds)).toBe('D');
  });

  it('repeated explicit switches return to the selected model without retaining earlier native overrides', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10) + settings('B', 100));
    now(200); expect(latestModelForRespawn(ds)).toBe('B');
    for (const [index, model] of ['C', 'D', 'C'].entries()) {
      const ms = 300 + index * 100;
      now(ms); writeSessionModelPin(ds, pin(model));
      const selected = ds.session.modelPin;
      const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
      const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
      now(ms + 10); appendFileSync(path, settings(model, ms + 10));
      now(ms + 20); nativeViewerSpawn(ds, model, boundary);
      now(ms + 30); await message(ds, { type: 'restart_result', attemptId: request!.attemptId,
        status: 'succeeded', appliedModelPin: { model, setAt: selected.setAt, nativeSessionId: sid, ...boundary } });
      now(ms + 40); expect(latestModelForRespawn(ds)).toBe(model);
      expect(ds.session.codexModelSelection.override).toBeUndefined();
    }
  });

  it('a late application receipt preserves an already persisted later manual model when rollout lookup is unavailable', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200); writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220));
    now(230); nativeViewerSpawn(ds, 'C', boundary);
    now(240); appendFileSync(path, settings('D', 240));
    now(300); expect(latestModelForRespawn(ds)).toBe('D'); // later choice is durable already
    rmSync(path); // a later read cannot currently recover the transcript
    now(310); await message(ds, { type: 'restart_result', attemptId: request!.attemptId, status: 'succeeded',
      appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } });
    now(320); expect(latestModelForRespawn(ds)).toBe('D');
  });

  it('the real worker restart consumes each explicit apply once before later recovery', async () => {
    const timers: Array<() => unknown> = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'codex', sessionId: 'probe-worker', workingDir: fixture, cliSessionId: sid },
      codexAutoUpgrade: undefined, cliSpawnGeneration: 1, cliRestartEpoch: 0,
      submitFailureChains: new Map(), inputDeliveryEvidence: new Map(), queuedActivationReceipts: new Map(),
      cliRestartInProgress: false, replacementSpawnInProgress: false, rawInputRestartGate: false,
      consecutiveInWorkerRestarts: 0, lastCliExitServerReplaced: false, restartSpendsFreshBudget,
      tmuxRestartTimer: null, remoteThreadId: sid, intentionallyRetiredBackends: new WeakSet(),
      effectiveBackendType: 'pty', isPromptReady: true, closeRequested: false,
      codexRpcEngine: undefined, classifyRestartTeardown, isRemoteBackendType, decideRestartFollowup, restartLaunchSettings,
      takeCodexModelPinApply, CliSpawnSupersededError: class extends Error {}, log: vi.fn(),
      revokeManagedTurnOriginForRestart: vi.fn(), stopOwnedSessionScope: vi.fn(),
      startScreenUpdates: vi.fn(), startStuckDetector: vi.fn(), adoptPendingLaunchConvergence: vi.fn(),
      codexRpcEligible: () => false, traexAutoModelRuntimeEligible: () => false, sandboxEnabled: () => false,
      prepareCodexNativeTitleGeneration: vi.fn(async () => {}), settleRestartAttemptOnReady: vi.fn(),
      releaseRawInputRestartGate: vi.fn(), flushPending: vi.fn(async () => {}), sendFatalWorkerErrorAndExit: vi.fn(async () => {}),
      setTimeout: (fn: () => unknown) => { timers.push(fn); return { unref() {} }; },
    };
    scope.backend = {};
    scope.killCli = vi.fn(() => { scope.backend = null; scope.isPromptReady = false; });
    scope.spawnCli = vi.fn(async () => { scope.backend = {}; scope.isPromptReady = true; });
    const restart = loadWorkerFunction<(reason: string, opts: { immediate: boolean; skipRestartBudget: boolean }) => Promise<void>>('restartCliProcess', scope);
    const intent = { model: 'C', setAt: new Date().toISOString() };
    applyWorkerLaunchModel(scope.lastInitConfig, { model: 'C', codexModelPinApply: intent });
    await restart('explicit card pin', { immediate: true, skipRestartBudget: true });
    await timers.shift()!();
    expect(scope.sendFatalWorkerErrorAndExit).not.toHaveBeenCalled();
    expect(scope.spawnCli.mock.calls[0][0].codexModelPinApply).toEqual(intent);
    await restart('subsequent ordinary recovery', { immediate: true, skipRestartBudget: true });
    await timers.shift()!();
    expect(scope.sendFatalWorkerErrorAndExit).not.toHaveBeenCalled();
    expect(scope.spawnCli.mock.calls[1][0].codexModelPinApply).toBeUndefined();
  });

  it('a transient checkpoint write failure neither strands readiness nor blocks receipt replay', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200); writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); const request = requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220));
    const receipt = { type: 'restart_result', attemptId: request!.attemptId, status: 'succeeded',
      appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } };
    store.__testOnly_setBeforeRowPersist(() => { throw new Error('injected checkpoint SQLITE_BUSY'); });
    await message(ds, receipt);
    expect(ds.workerReady).toBe(true);
    expect(readPersistedSessionRows(dataDir, appId)[ds.session.sessionId]
      .codexModelSelection?.appliedPinSetAt).toBeUndefined();

    store.__testOnly_setBeforeRowPersist(undefined);
    await message(ds, receipt);
    expect(ds.workerReady).toBe(true);
    expect(readPersistedSessionRows(dataDir, appId)[ds.session.sessionId]
      .codexModelSelection?.appliedPinSetAt).toBe(selected.setAt);
    store.init(appId);
    expect(store.getSession(ds.session.sessionId).codexModelSelection?.appliedPinSetAt).toBe(selected.setAt);
  });

  it('retries a failed checkpoint with controlled timers and no second worker receipt', async () => {
    const ds = subject();
    appendFileSync(path, settings('A', 10));
    now(200); writeSessionModelPin(ds, pin('C'));
    const selected = ds.session.modelPin;
    now(210); requestSessionRestart(ds, observer(), { applyModelPinNow: true });
    const boundary = { startedAtMs: Date.now(), settingsCursor: readCodexModelSettingsCursor(path)?.cursor };
    now(220); appendFileSync(path, settings('C', 220));
    const request = ds.worker.send.mock.calls[0][0];
    const receipt = { type: 'restart_result', attemptId: request.attemptId, status: 'succeeded',
      appliedModelPin: { model: 'C', setAt: selected.setAt, nativeSessionId: sid, ...boundary } };
    let failures = 0;
    store.__testOnly_setBeforeRowPersist(() => {
      if (failures++ === 0) throw new Error('injected transient checkpoint SQLITE_BUSY');
    });
    await message(ds, receipt);
    expect(ds.workerReady).toBe(true);
    expect(readPersistedSessionRows(dataDir, appId)[ds.session.sessionId]
      .codexModelSelection?.appliedPinSetAt).toBeUndefined();

    // No second restart_result is delivered: recovery must come from the daemon's
    // own bounded retry, not from an artificial replay in the test.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readPersistedSessionRows(dataDir, appId)[ds.session.sessionId]
      .codexModelSelection?.appliedPinSetAt).toBe(selected.setAt);
    store.init(appId);
    expect(store.getSession(ds.session.sessionId).codexModelSelection?.appliedPinSetAt).toBe(selected.setAt);
  });
});
