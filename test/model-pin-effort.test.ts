import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { getDaemonReplyCardUsageSnapshot, getDaemonStreamingCardUsageSnapshot, updateOnlyLoopsEffort, sessionReasoningControl, setSessionReasoningEffort, setTopicReasoningEffort, updateCodexCliEffort, updateCodexAppEffort, writeSessionModelPin, supportsClaudeSessionSettings,
  initWorkerPool, setActiveSessionsRegistry, requestSessionRestart, __testOnly_resetRestartCoordinator, __testOnly_sessionAgentConfig, __testOnly_setupWorkerHandlers, latestPinEffortForRespawn } from '../src/core/worker-pool.js';
import { activeSessionKey } from '../src/core/types.js';
import { clearModelPins } from '../src/core/model-pin-store.js';
import { ModelPinBusyError, modelPinText } from '../src/core/model-pin.js';
import { resolveSessionModelPinView } from '../src/core/session-model.js';
import { applyWorkerLaunchModel } from '../src/core/worker-launch-model.js';
const app = 'pin-effort-app';
const model = 'gpt-6.1-terra';
let dir: string, previous: string;
let bot: any;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pin-effort-')); previous = config.session.dataDir; config.session.dataDir = dir;
  store.init(app); __testOnly_resetRestartCoordinator();
  bot = { cliId: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' };
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot }) as any);
});
afterEach(() => {
  setActiveSessionsRegistry(new Map());
  store.__testOnly_setBeforeRowPersist(undefined); __testOnly_resetRestartCoordinator(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  config.session.dataDir = previous; store.init(app); rmSync(dir, { recursive: true, force: true });
});
function fixture(cliId = 'codex') {
  bot.cliId = cliId;
  const s = store.createSession('chat', crypto.randomUUID(), 'topic');
  Object.assign(s, { larkAppId: app, cliId, model, backendType: 'tmux', reasoningEffort: 'high', agentFrozen: true,
    modelPin: { model, effort: 'high', source: 'topic-header', setBy: 'owner', setAt: '2026-11-06T00:00:00Z' } });
  store.updateSession(s, { modelPinWrite: true });
  const worker: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
  const ds: any = { session: s, worker, workerReady: true, cliReady: true, workerGeneration: 1, activeModel: model,
    initConfig: { cliId, backendType: 'tmux', model, reasoningEffort: 'high' }, activeReasoningEffort: 'high',
    larkAppId: app, chatId: 'chat', lastScreenStatus: 'idle', hasHistory: true };
  return { ds, worker };
}
function receipt(worker: any, type = 'codex_cli_effort_result') {
  const msg = worker.send.mock.calls.at(-1)[0];
  worker.emit('message', { type, requestId: msg.requestId, status: 'future_only', reason: type === 'codex_cli_effort_result' ? 'cli_next_turn' : undefined });
}
it('omits standalone effort when pinning an Antigravity built-in tier variant and restores unpinned effort on clear', () => {
  const { ds, worker } = fixture('antigravity');
  bot.model = 'gemini-4-neon';
  ds.session.reasoningEffort = 'medium';
  const variant = 'gemini-4-neon-high';
  writeSessionModelPin(ds, { model: variant, source: 'card', setBy: 'owner', setAt: new Date().toISOString() });

  requestSessionRestart(ds, { source: 'card', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'restart', model: variant, reasoningEffort: null });

  __testOnly_resetRestartCoordinator();
  store.init(app);
  const row = store.getOwnedSession(ds.session.sessionId)!;
  const restored = { ...ds, worker: null, session: row };
  expect(__testOnly_sessionAgentConfig(restored, bot)).toMatchObject({ model: variant, reasoningEffort: undefined });
  writeSessionModelPin(restored, undefined);
  expect(__testOnly_sessionAgentConfig(restored, bot).reasoningEffort).toBe('medium');
});

it('purges an out-of-table Antigravity effort on a base model but keeps it for tier models', () => {
  // P2-4 regression: the Antigravity keep exemption must be scoped to models that
  // encode the tier in the id. A legacy ultra on an unsuffixed base model is
  // refuted by the static table and must be purged from the session row.
  const bad = agyNoPinFixture('ultra');
  bot.model = 'gemini-4-neon';
  const badLaunch = __testOnly_sessionAgentConfig({ ...bad.ds, worker: null }, bot);
  expect(badLaunch.reasoningEffort).toBeUndefined();
  expect(store.getOwnedSession(bad.ds.session.sessionId)?.reasoningEffort).toBeUndefined();

  // A mismatched level on a tier model is retained for the switch-back restore,
  // while this launch still omits --effort via the resolver.
  const tier = agyNoPinFixture('medium');
  bot.model = 'gemini-4-neon-high';
  tier.ds.session.model = 'gemini-4-neon-high';
  tier.ds.activeModel = 'gemini-4-neon-high';
  tier.ds.initConfig.model = 'gemini-4-neon-high';
  const tierLaunch = __testOnly_sessionAgentConfig({ ...tier.ds, worker: null }, bot);
  expect(tierLaunch.model).toBe('gemini-4-neon-high');
  expect(tierLaunch.reasoningEffort).toBeUndefined();
  expect(store.getOwnedSession(tier.ds.session.sessionId)?.reasoningEffort).toBe('medium');
});

/** A genuinely never-pinned Antigravity session (the shared `fixture()` always
 *  writes a topic-header pin, which updateSession rehydrates onto the row). */
function agyNoPinFixture(effort: string | undefined = 'medium') {
  bot.cliId = 'antigravity';
  const s = store.createSession('chat', crypto.randomUUID(), 'topic');
  Object.assign(s, { larkAppId: app, cliId: 'antigravity', model: 'gemini-4-neon', backendType: 'tmux',
    ...(effort === undefined ? {} : { reasoningEffort: effort }), agentFrozen: true });
  store.updateSession(s);
  const worker: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
  const ds: any = { session: s, worker, workerReady: true, cliReady: true, workerGeneration: 1, activeModel: 'gemini-4-neon',
    initConfig: { cliId: 'antigravity', backendType: 'tmux', model: 'gemini-4-neon', ...(effort === undefined ? {} : { reasoningEffort: effort }) },
    activeReasoningEffort: effort, larkAppId: app, chatId: 'chat', lastScreenStatus: 'idle', hasHistory: true };
  return { ds, worker };
}

function wireAgyRestart() {
  const { ds, worker } = agyNoPinFixture();
  Object.assign(worker, { connected: true, pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter() });
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => dir,
    getActiveCount: () => 1, closeSession: vi.fn(),
  } as any);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  __testOnly_setupWorkerHandlers(ds, worker, { ready: true, failureNotified: false });
  // Handler installation starts a fresh runtime observation window. The
  // in-place restart regression below begins with the last known live effort.
  ds.activeModel = 'gemini-4-neon-medium';
  ds.activeReasoningEffort = 'medium';
  return { ds, worker };
}

function requestAgyRestart(ds: any, worker: any): any {
  requestSessionRestart(ds, { source: 'card', notify: async () => {} });
  const msg = worker.send.mock.calls.map((call: any[]) => call[0]).find((value: any) => value?.type === 'restart');
  expect(msg).toMatchObject({ type: 'restart' });
  return msg;
}

it('#5289 clears stale Antigravity effort on restart when the effective model is -thinking', () => {
  const { ds, worker } = agyNoPinFixture('medium');
  bot.model = 'gemini-3.1-pro-low-thinking';
  // The tri-state patch must explicitly send null: an omitted key leaves the
  // worker's lastInitConfig.reasoningEffort untouched and argv keeps --effort.
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: null });

  // The full restart IPC carries the cleared effort alongside the new model.
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  const restartMsg = worker.send.mock.calls.at(-1)?.[0];
  expect(restartMsg).toMatchObject({ type: 'restart', model: 'gemini-3.1-pro-low-thinking', reasoningEffort: null });
});

it('#5289 clears stale effort for a no-pin -thinking model even when the row effort is absent', () => {
  // The worker snapshot can still hold a level from an earlier launch even if
  // the durable row was already normalised; the explicit null must be emitted.
  const { ds } = agyNoPinFixture(undefined);
  ds.initConfig.reasoningEffort = 'high';
  bot.model = 'claude-opus-4-6-thinking';
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: null });
});

it('#5289 entryAgent -thinking snapshot omits stale effort on cold launch and restart patch', () => {
  const { ds } = agyNoPinFixture('high');
  ds.session.cliLaunchSnapshot = {
    state: 'resolved', entryAgent: { kind: 'entry' }, cliId: 'antigravity',
    model: 'claude-opus-4-6-thinking', reasoningEffort: 'high', startupCommands: [],
  };
  const launch = __testOnly_sessionAgentConfig({ ...ds, worker: null }, bot);
  expect(launch.model).toBe('claude-opus-4-6-thinking');
  expect(launch.reasoningEffort).toBeUndefined();
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: null });
});

it('#5289 keeps the original no-pin effort behaviour for effort-capable Antigravity models', () => {
  const { ds } = agyNoPinFixture('medium');
  bot.model = 'gemini-4-neon';
  // No-pin supported models keep the historical empty patch (worker retains
  // its snapshot); the cold-launch resolver still carries the level explicitly.
  expect(latestPinEffortForRespawn(ds)).toEqual({});
  const launch = __testOnly_sessionAgentConfig({ ...ds, worker: null }, bot);
  expect(launch).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'medium' });
});

it('#5289 re-asserts the saved level once after a thinking-null clears the worker snapshot', () => {
  // Adversarial two-hop: thinking restart sends null and clears the worker
  // snapshot; switching the live bot model back to an effort-capable id and
  // restarting must restore the durable row's level instead of retaining the
  // cleared snapshot through the usual empty patch.
  const { ds } = agyNoPinFixture('medium');
  const snapshot: { model?: string; reasoningEffort?: string } = {
    model: 'gemini-4-neon', reasoningEffort: 'medium',
  };
  bot.model = 'gemini-3.1-pro-low-thinking';
  const thinkingPatch = latestPinEffortForRespawn(ds);
  expect(thinkingPatch).toEqual({ reasoningEffort: null });
  expect(ds.antigravityEffortClearedForRespawn).toBe(true);
  applyWorkerLaunchModel(snapshot, thinkingPatch);
  expect(snapshot.reasoningEffort).toBeUndefined();

  bot.model = 'gemini-4-neon';
  const restorePatch = latestPinEffortForRespawn(ds);
  expect(restorePatch).toEqual({ reasoningEffort: 'medium' });
  expect(ds.antigravityEffortClearedForRespawn).toBe(false);
  applyWorkerLaunchModel(snapshot, restorePatch);
  expect(snapshot.reasoningEffort).toBe('medium');

  // The re-assertion is one-shot: a steady-state capable model returns the
  // historical empty patch again (no wire-shape change).
  expect(latestPinEffortForRespawn(ds)).toEqual({});
});

it('refreshes OnlyLoops card choices from the official session catalogue and isolates worker generations', async () => {
  const { ds } = fixture('onlyloops');
  bot.customModelsOnly = true;
  bot.customModels = [model, 'group/neon'];
  const control = () => getDaemonStreamingCardUsageSnapshot(ds, 'onlyloops').reasoningControl?.onlyloops;
  await vi.waitFor(() => expect(control()?.models).toEqual([model, 'group/neon']));
  expect(control()?.currentModel).toBe(model);
  ds.workerGeneration++;
  bot.customModels = ['group/new'];
  expect(control()?.models).toBeUndefined();
  await vi.waitFor(() => expect(control()?.models).toEqual(['group/new']));
});

it('shows the effective OnlyLoops pin live and on cold resume while retaining the session fallback', () => {
  const { ds } = fixture('onlyloops');
  writeSessionModelPin(ds, { model, effort: 'low', source: 'card', setBy: 'owner', setAt: new Date().toISOString() });
  ds.activeReasoningEffort = 'low';
  expect(ds.session.reasoningEffort).toBe('high');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: false });
  ds.worker = null;
  ds.session.suspendedColdResume = true;
  ds.activeModel = undefined;
  ds.initConfig = undefined;
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true, nextTurn: false });
  expect(__testOnly_sessionAgentConfig(ds, bot).reasoningEffort).toBe('low');
  writeSessionModelPin(ds, undefined);
  expect(sessionReasoningControl(ds)?.selected).toBe('high');
});

it.each(['medium', 'high'] as const)('saves %s to a different pinned OnlyLoops model while suspended', effort => {
  const { ds } = fixture('onlyloops');
  writeSessionModelPin(ds, { model: 'group/neon', effort: 'low', source: 'card', setBy: 'owner', setAt: new Date().toISOString() });
  ds.worker = null;
  ds.session.suspendedColdResume = true;
  ds.activeModel = undefined;
  ds.initConfig = undefined;
  expect(ds.session.model).toBe(model);
  expect(setSessionReasoningEffort(ds, effort, { source: 'card', setBy: 'owner' })).toBe('saved');
  store.init(app);
  const restored = { ...ds, session: store.getOwnedSession(ds.session.sessionId)! };
  expect(restored.session.modelPin).toMatchObject({ model: 'group/neon', effort });
  expect(sessionReasoningControl(restored)?.selected).toBe(effort);
  expect(__testOnly_sessionAgentConfig(restored, bot).reasoningEffort).toBe(effort);
});

it('offers only native OnlyLoops levels, persists a confirmed next-turn change and saves suspended preferences', async () => {
  const { ds, worker } = fixture('onlyloops');
  ds.initConfig.backendType = 'pty';
  ds.lastScreenStatus = 'working';
  expect(sessionReasoningControl(ds)).toMatchObject({ choices: ['low', 'medium', 'high'], onlyloops: { modelPicker: true } });
  const update = updateOnlyLoopsEffort(ds, 'medium', undefined, () => true, { source: 'card', setBy: 'owner' });
  expect(worker.send.mock.calls[0][0]).toMatchObject({ type: 'onlyloops_effort', effort: 'medium' });
  expect(ds.session.reasoningEffort).toBe('high');
  receipt(worker, 'onlyloops_effort_result');
  expect((await update).status).toBe('future_only');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'medium', pending: true, nextTurn: true });
  ds.activeReasoningEffort = 'medium';
  expect(sessionReasoningControl(ds)?.pending).toBe(false);
  ds.worker = null; ds.session.suspendedColdResume = true;
  expect(sessionReasoningControl(ds)?.onlyloops?.modelPicker).toBe(false);
  expect(setSessionReasoningEffort(ds, 'low', { source: 'card', setBy: 'owner' })).toBe('saved');
  store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)).toMatchObject({ reasoningEffort: 'low', modelPin: { effort: 'low' } });
  ds.initConfig.adoptMode = true;
  expect(sessionReasoningControl(ds)).toBeUndefined();
});

it('binds a live OnlyLoops effort receipt to the effective launch model when activeModel drifted', async () => {
  // Regression: after a future_only model apply the runtime activeModel can name
  // the model still running the current turn while the pin/launch target is N.
  // The ACP effort receipt must persist onto the pin keyed by the launch model,
  // not currentEffortModel() which prefers activeModel and would miss the pin.
  const { ds, worker } = fixture('onlyloops');
  ds.initConfig.backendType = 'pty';
  const launchModel = ds.session.modelPin.model;
  ds.activeModel = 'group/runtime-still-on-old-turn';
  ds.initConfig.model = launchModel;
  const update = updateOnlyLoopsEffort(ds, 'medium', undefined, () => true, { source: 'card', setBy: 'owner' });
  receipt(worker, 'onlyloops_effort_result');
  expect((await update).status).toBe('future_only');
  expect(ds.session.modelPin).toMatchObject({ model: launchModel, effort: 'medium' });
  store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)).toMatchObject({
    reasoningEffort: 'medium',
    modelPin: { model: launchModel, effort: 'medium' },
  });
  // The effective card selection now resolves the new level from the matching pin.
  expect(sessionReasoningControl(ds)?.selected).toBe('medium');
});

it('the real suspended-session effort entry commits the later selection and pin in one SQLite write', () => {
  const { ds } = fixture(); ds.worker = null; ds.session.suspendedColdResume = true;
  expect(setSessionReasoningEffort(ds, 'low', { source: 'card', setBy: 'owner' })).toBe('saved');
  expect(ds.session.modelPin.effort).toBe('low');
  store.init(app); const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(row.modelPin?.effort).toBe('low'); expect(row.reasoningEffort).toBe('low');
  expect(__testOnly_sessionAgentConfig({ ...ds, session: row }, bot).reasoningEffort).toBe('low');
  expect(latestPinEffortForRespawn({ ...ds, session: row })).toEqual({ reasoningEffort: 'low' });
});
it.each([true, false])('Claude card saves an idle session preference for restart (pin=%s)', pinned => {
  const { ds, worker } = fixture('claude-code');
  if (!pinned) {
    delete ds.session.modelPin;
    store.updateSession(ds.session, { modelPinWrite: true });
  }
  expect(setSessionReasoningEffort(ds, 'medium', { source: 'card', setBy: 'owner' })).toBe('saved');
  expect(ds.activeReasoningEffort).toBe('high');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'medium', pending: true });
  expect(worker.send).not.toHaveBeenCalled();

  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'restart', reasoningEffort: 'medium' });
  store.init(app);
  const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(row.reasoningEffort).toBe('medium');
  expect(row.modelPin?.effort).toBe(pinned ? 'medium' : undefined);
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null, session: row }, bot).reasoningEffort).toBe('medium');
});

it('Claude card saves while suspended and refuses busy or environment-shadowed sessions', () => {
  const { ds, worker } = fixture('claude-code');
  ds.lastScreenStatus = 'working';
  expect(setSessionReasoningEffort(ds, 'xhigh')).toBe('busy');
  expect(ds.session.reasoningEffort).toBe('high');

  ds.lastScreenStatus = 'idle';
  bot.env = { CLAUDE_CODE_EFFORT_LEVEL: 'auto' };
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBe('env');
  expect(setSessionReasoningEffort(ds, 'xhigh')).toBe('unsupported');
  expect(ds.session.reasoningEffort).toBe('high');

  delete bot.env;
  ds.worker = null;
  ds.session.suspendedColdResume = true;
  store.updateSession(ds.session);
  expect(setSessionReasoningEffort(ds, 'xhigh')).toBe('saved');
  expect(worker.send).not.toHaveBeenCalled();
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'xhigh', pending: true });
  store.init(app);
  const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(__testOnly_sessionAgentConfig({ ...ds, session: row }, bot).reasoningEffort).toBe('xhigh');
});

it('Claude card offers the in-place apply only when the bot turned it on', () => {
  const { ds } = fixture('claude-code');
  expect(sessionReasoningControl(ds)?.claude?.applyNow).toBeUndefined();
  bot.claudeEffortApplyNow = false;
  expect(sessionReasoningControl(ds)?.claude?.applyNow).toBeUndefined();
  bot.claudeEffortApplyNow = true;
  expect(sessionReasoningControl(ds)?.claude?.applyNow).toBe(true);
  const codex = fixture('codex');
  expect(sessionReasoningControl(codex.ds)?.claude).toBeUndefined();
});

it('Claude effort preserves concurrent metadata and refuses to overwrite a newer preference', () => {
  const { ds } = fixture('claude-code');
  delete ds.session.modelPin;
  store.updateSession(ds.session, { modelPinWrite: true });
  const detached = { ...ds, session: structuredClone(ds.session) };
  const stale = { ...ds, session: structuredClone(ds.session) };
  store.updateSession({ ...ds.session, title: 'Updated title' });
  expect(setSessionReasoningEffort(detached, 'medium')).toBe('saved');
  // The stale callback looks like a duplicate of its cached setting.
  expect(() => setSessionReasoningEffort(stale, 'high')).toThrow('session_effort_changed');
  expect(store.getOwnedSession(ds.session.sessionId)).toMatchObject({ title: 'Updated title', reasoningEffort: 'medium' });
});

it('Claude effort rejects startup overrides and read isolation in suspended sessions', () => {
  const { ds } = fixture('claude-code');
  ds.initConfig = undefined;
  ds.worker = null;
  ds.session.suspendedColdResume = true;
  bot.startupCommands = ['/effort low'];
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBe('startup');
  expect(setSessionReasoningEffort(ds, 'max')).toBe('unsupported');
  expect(ds.session.reasoningEffort).toBe('high');
  bot.startupCommands = ['/effort status'];
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBeUndefined();
  bot.readIsolation = true;
  expect(sessionReasoningControl(ds)).toBeUndefined();
});

it('Claude does not treat a warm reattach init preference as proof of live effort', () => {
  const { ds } = fixture('claude-code');
  ds.activeReasoningEffort = undefined;
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'high', pending: true });
  ds.activeReasoningEffort = 'high';
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'high', pending: false });
});

it('Claude keeps a replacement model effort pending until that model is launched', () => {
  const { ds } = fixture('claude-code');
  const pin = { model: 'sonnet', source: 'card' as const, setBy: 'owner', setAt: new Date().toISOString() };
  writeSessionModelPin(ds, pin, { compareAndSet: true });
  expect(sessionReasoningControl(ds)).toMatchObject({ claude: { model: 'sonnet' }, selected: 'high', pending: true });
  ds.session.model = 'sonnet';
  ds.statuslineActiveModelStale = true;
  expect(sessionReasoningControl(ds)?.pending).toBe(true);
  ds.statuslineActiveModelStale = false;
  ds.activeModel = 'claude-sonnet-5';
  expect(sessionReasoningControl(ds)?.pending).toBe(false);
});

it('Claude card model and effort writes reject a replaced worker or a newer pin', () => {
  const { ds } = fixture('claude-code');
  const pin = { model: 'sonnet', source: 'card' as const, setBy: 'owner', setAt: new Date().toISOString() };
  const stale = { ...ds, session: structuredClone(ds.session) };
  store.updateSession({ ...ds.session, workerGeneration: 2, cliSessionId: 'replacement' });
  expect(() => writeSessionModelPin(stale, pin, { compareAndSet: true })).toThrow('session_model_changed');
  expect(() => setSessionReasoningEffort(stale, 'medium')).toThrow('session_effort_changed');
  const current = { ...ds, workerGeneration: 2, session: structuredClone(store.getOwnedSession(ds.session.sessionId)!) };
  writeSessionModelPin(current, pin, { compareAndSet: true });
  expect(() => writeSessionModelPin(stale, undefined, { compareAndSet: true })).toThrow('model_pin_changed');
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toEqual(pin);
});

it('Claude restart and cold resume both use a resolved CLI snapshot effort', () => {
  const { ds } = fixture('claude-code');
  delete ds.session.modelPin;
  delete ds.session.reasoningEffort;
  ds.session.cliLaunchSnapshot = { state: 'resolved', cliId: 'claude-code', reasoningEffort: 'medium', startupCommands: [] };
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: 'medium' });
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null }, bot).reasoningEffort).toBe('medium');
});

it('Claude does not copy a model pin effort onto a case-distinct gateway ID', () => {
  const { ds } = fixture('claude-code');
  const pin = { model: 'gateway/Alpha', effort: 'max' as const, source: 'card' as const, setBy: 'owner', setAt: new Date().toISOString() };
  writeSessionModelPin(ds, pin, { compareAndSet: true });
  expect(latestPinEffortForRespawn({ ...ds, spawnModelOverride: 'gateway/alpha' })).toEqual({ reasoningEffort: 'high' });
  writeSessionModelPin(ds, { ...pin, model: 'gateway/alpha', effort: undefined }, { compareAndSet: true });
  expect(ds.session.modelPin.effort).toBeUndefined();
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: 'high' });
});

it('Claude non-CAS modelpin retains effort only for the exact-case model ID', () => {
  const { ds } = fixture('claude-code');
  const pin = { model: 'gateway/Alpha', effort: 'max' as const, source: 'command' as const, setBy: 'owner', setAt: new Date().toISOString() };
  writeSessionModelPin(ds, pin);
  writeSessionModelPin(ds, { ...pin, effort: undefined });
  expect(ds.session.modelPin.effort).toBe('max');

  writeSessionModelPin(ds, { ...pin, model: 'gateway/alpha', effort: undefined });
  expect(ds.session.modelPin.effort).toBeUndefined();
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBeUndefined();
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: 'high' });
});

it('Claude card uses the live worker policy on restart and the bot policy on cold resume', () => {
  const { ds } = fixture('claude-code');
  const key = 'CLAUDE_CODE_EFFORT_LEVEL';
  vi.stubEnv(key, 'auto');
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBe('env');
  bot.envPolicy = { mode: 'strict' };
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBe('env');
  ds.worker = null;
  ds.session.suspendedColdResume = true;
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBeUndefined();
  bot.envPolicy = { mode: 'strict', inherit: [key] };
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBe('env');
  bot.envUnset = [key];
  expect(sessionReasoningControl(ds)?.claude?.disabledBy).toBeUndefined();
});

it.each([true, false])('Claude omits incompatible launch effort while keeping the saved choice (/cli=%s)', viaCli => {
  const { ds } = fixture('claude-code');
  delete ds.session.modelPin;
  if (viaCli) ds.session.cliLaunchSnapshot = { state: 'resolved', cliId: 'claude-code', reasoningEffort: 'high', startupCommands: [] };
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(setSessionReasoningEffort(ds, 'max')).toBe('saved');
  bot.model = 'haiku';
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: null });
  const launch = __testOnly_sessionAgentConfig({ ...ds, worker: null }, bot);
  expect(launch).toMatchObject({ model: 'haiku', reasoningEffort: undefined });
  expect(store.getOwnedSession(ds.session.sessionId)?.reasoningEffort).toBe('max');
  bot.model = 'opus';
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null }, bot).reasoningEffort).toBe('max');
});

it('Claude card offers effort for the next launch model and excludes unsupported managed runtimes', () => {
  const { ds } = fixture('claude-code');
  expect(sessionReasoningControl(ds)?.choices).toContain('xhigh');
  expect(sessionReasoningControl({ ...ds, activeModel: 'claude-haiku-4-5-20251001' })?.pending).toBe(true);
  const haiku = { ...ds, session: { ...ds.session, modelPin: { ...ds.session.modelPin, model: 'haiku' } } };
  expect(supportsClaudeSessionSettings(haiku)).toBe(true);
  expect(sessionReasoningControl(haiku)).toBeUndefined();
  for (const blocked of [{ wrapperCli: 'wrapper claude' }, { sandbox: true }, { adoptMode: true },
    { readIsolation: true }, { backendType: 'riff' }]) {
    expect(sessionReasoningControl({ ...ds, initConfig: { ...ds.initConfig, ...blocked } })).toBeUndefined();
  }
});

it('receipt-confirmed Codex /effort persists pin and restart/cold restore use the newer effort', async () => {
  const { ds, worker } = fixture();
  const result = updateCodexCliEffort(ds, 'low', 1000, () => true, { source: 'command', setBy: 'owner' }); receipt(worker);
  expect(await result).toMatchObject({ status: 'future_only' });
  expect(ds.activeReasoningEffort).toBe('high'); expect(ds.session.modelPin.effort).toBe('low');
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)[0]).toMatchObject({ type: 'restart', model, reasoningEffort: 'low' });
  store.init(app); const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null, session: row }, bot).reasoningEffort).toBe('low');
});
it('admits a Codex TUI in an hc terminal to the worker effort menu, but not one in zmx', async () => {
  const { ds, worker } = fixture(); ds.initConfig.backendType = 'hc';
  const result = updateCodexCliEffort(ds, 'low', 1000);
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'codex_cli_effort' });
  receipt(worker);
  expect(await result).toMatchObject({ status: 'future_only' });
  worker.send.mockClear(); ds.initConfig.backendType = 'zmx';
  expect(await updateCodexCliEffort(ds, 'medium', 1000)).toEqual({ status: 'unavailable', reason: 'cli_menu_unavailable' });
  expect(worker.send).not.toHaveBeenCalled();
});
it.each(['codex', 'codex-app'])('a failed %s receipt write rolls back session, pin and launch snapshot together', async cliId => {
  const { ds, worker } = fixture(cliId); const before = structuredClone(ds.session.modelPin);
  store.__testOnly_setBeforeRowPersist(() => { throw new Error('disk failure'); });
  const fn = cliId === 'codex' ? updateCodexCliEffort : updateCodexAppEffort;
  const pending = fn(ds, 'low'); receipt(worker, cliId === 'codex' ? 'codex_cli_effort_result' : 'codex_app_effort_result');
  expect(await pending).toEqual({ status: 'error' });
  expect(ds.session.modelPin).toEqual(before); expect(ds.session.reasoningEffort).toBe('high');
  expect(ds.initConfig.reasoningEffort).toBe('high');
  store.__testOnly_setBeforeRowPersist(undefined); store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toEqual(before);
});
it.each(['codex', 'codex-app'])('%s cannot commit a receipt after operator permission is revoked', async cliId => {
  const { ds, worker } = fixture(cliId); let allowed = true;
  const fn = cliId === 'codex' ? updateCodexCliEffort : updateCodexAppEffort;
  const pending = fn(ds, 'low', 1000, () => allowed); allowed = false;
  receipt(worker, cliId === 'codex' ? 'codex_cli_effort_result' : 'codex_app_effort_result');
  expect(await pending).toEqual({ status: 'error' }); expect(ds.session.modelPin.effort).toBe('high');
});
it('native effort waits serialize explicit pin updates and timeout without overwriting intent', async () => {
  vi.useFakeTimers(); const { ds } = fixture();
  const pending = updateCodexCliEffort(ds, 'low', 100);
  expect(() => writeSessionModelPin(ds, { ...ds.session.modelPin, effort: 'medium' })).toThrow();
  expect(() => clearModelPins(app, undefined, { findActive: () => ds, assertMutable: () => { throw new ModelPinBusyError([{ sessionId: ds.session.sessionId, reason: 'effort_change' }]); }, publish() {} })).toThrow(ModelPinBusyError);
  await vi.advanceTimersByTimeAsync(100); expect(await pending).toEqual({ status: 'error' });
  expect(ds.session.modelPin.effort).toBe('high');
  expect(writeSessionModelPin(ds, { ...ds.session.modelPin, effort: 'medium' })).toBe(true);
});
it('a model switch while waiting invalidates the old native receipt', async () => {
  const { ds, worker } = fixture(); const pending = updateCodexCliEffort(ds, 'low');
  ds.activeModel = 'gpt-6-astra'; receipt(worker);
  expect(await pending).toEqual({ status: 'error' }); expect(ds.session.modelPin.effort).toBe('high');
});
it('TraeX actual topic effort entry preserves the newer matching pin effort', () => {
  const { ds } = fixture('traex'); ds.session.modelPin.model = ds.activeModel = ds.initConfig.model = 'gpt-5.4';
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(setTopicReasoningEffort(ds, 'low', { source: 'card', setBy: 'owner' })).toBe('saved');
  expect(ds.session.modelPin.effort).toBe('low'); store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBe('low');
});
it('an effort edit for a different runtime model leaves the pin effort unchanged', async () => {
  const { ds, worker } = fixture(); ds.activeModel = ds.initConfig.model = 'gpt-6-astra';
  const pending = updateCodexCliEffort(ds, 'low'); receipt(worker);
  expect(await pending).toMatchObject({ status: 'future_only' }); expect(ds.session.modelPin.effort).toBe('high');
});

it('the actual /effort command rechecks operator permission before committing its native receipt', async () => {
  const { handleCommand } = await import('../src/core/command-handler.js');
  const { sessionKey } = await import('../src/core/types.js');
  const dispatcher = await import('../src/im/lark/event-dispatcher.js');
  let allowed = true; vi.spyOn(dispatcher, 'canOperate').mockImplementation(() => allowed);
  const { ds, worker } = fixture(); const root = ds.session.rootMessageId;
  const deps: any = { activeSessions: new Map([[sessionKey(root, app), ds]]), sessionReply: vi.fn(async () => 'reply') };
  const pending = handleCommand('/effort', root, { messageId: 'effort-command', senderId: 'owner', content: '/effort low', msgType: 'text' } as any, deps, app);
  expect(worker.send.mock.calls[0][0].type).toBe('codex_cli_effort');
  allowed = false; receipt(worker); await pending;
  expect(ds.session.modelPin.effort).toBe('high'); expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBe('high');
});

it.each([false, true])('the /effort reply distinguishes shared ownership from a temporarily unavailable menu (shared=%s)', async shared => {
  const { handleCommand } = await import('../src/core/command-handler.js');
  const { sessionKey } = await import('../src/core/types.js');
  const { t } = await import('../src/i18n/index.js');
  const dispatcher = await import('../src/im/lark/event-dispatcher.js');
  vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);
  const { ds, worker } = fixture();
  if (shared) ds.session.existingAppServerEndpoint = 'ws://localhost:9912';
  else ds.workerReady = false;
  const root = ds.session.rootMessageId;
  const reply = vi.fn(async () => 'reply');
  const deps: any = { activeSessions: new Map([[sessionKey(root, app), ds]]), sessionReply: reply };
  await handleCommand('/effort', root, { messageId: 'demo-command', senderId: 'owner', content: '/effort low', msgType: 'text' } as any, deps, app);
  expect(reply.mock.calls[0]).toContain(t(shared ? 'cmd.effort.shared_adopt' : 'cmd.effort.cli_menu_unavailable', undefined, 'zh'));
  expect(worker.send).not.toHaveBeenCalled();
});

it('a restart begun while the native setting is pending invalidates its late receipt', async () => {
  const { ds, worker } = fixture(); const pending = updateCodexCliEffort(ds, 'low');
  const requestId = worker.send.mock.calls[0][0].requestId;
  requestSessionRestart(ds, { source: 'dashboard', notify: async () => {} });
  worker.emit('message', { type: 'codex_cli_effort_result', requestId, status: 'future_only', reason: 'cli_next_turn' });
  expect(await pending).toEqual({ status: 'error' }); expect(ds.session.modelPin.effort).toBe('high');
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBe('high');
});

it('the Codex App receipt persists the later effort into its matching pin', async () => {
  const { ds, worker } = fixture('codex-app');
  const pending = updateCodexAppEffort(ds, 'low', 1000, () => true, { source: 'command', setBy: 'owner' });
  receipt(worker, 'codex_app_effort_result'); expect(await pending).toMatchObject({ status: 'future_only' });
  store.init(app); expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBe('low');
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null, session: store.getOwnedSession(ds.session.sessionId) }, bot).reasoningEffort).toBe('low');
});
it('the actual cold preference entry does not treat a differing pin effort as an unchanged legacy preference', () => {
  const { ds } = fixture(); ds.worker = null; ds.session.suspendedColdResume = true;
  ds.session.reasoningEffort = 'low'; store.updateSession(ds.session); // legacy fallback already low; pin remains high
  expect(setSessionReasoningEffort(ds, 'low', { source: 'card', setBy: 'owner' })).toBe('saved');
  expect(ds.session.modelPin.effort).toBe('low'); store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.effort).toBe('low');
});

it.each(['cleared', 'replaced', 'same timestamp'])('a detached effort selection cannot overwrite a pin that was %s in SQLite', change => {
  const { ds } = fixture(); ds.worker = null; ds.session.suspendedColdResume = true;
  const stale: any = { ...ds, session: structuredClone(ds.session) };
  store.mutateOwnedSessionsAtomically([ds.session.sessionId], rows => {
    const row = rows.get(ds.session.sessionId)!;
    if (change === 'cleared') delete row.modelPin;
    else row.modelPin = { ...row.modelPin!, effort: 'medium', setBy: 'new-owner',
      setAt: change === 'same timestamp' ? row.modelPin!.setAt : '2026-11-06T01:00:00Z' };
  }, { modelPinWrite: true });
  const expected = structuredClone(store.getOwnedSession(ds.session.sessionId));
  expect(() => setSessionReasoningEffort(stale, 'low', { source: 'card', setBy: 'owner' })).toThrow('model_pin_changed');
  expect(stale.session.modelPin.effort).toBe('high');
  store.init(app); const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(row.modelPin).toEqual(expected?.modelPin); expect(row.reasoningEffort).toBe('high');
});
it('a detached matching effort selection reads the new row and preserves unrelated durable changes', () => {
  const { ds } = fixture(); ds.worker = null; ds.session.suspendedColdResume = true;
  ds.session = structuredClone(ds.session);
  store.mutateOwnedSessionsAtomically([ds.session.sessionId], rows => { rows.get(ds.session.sessionId)!.title = 'new durable title'; });
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  store.init(app); const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(row.modelPin?.effort).toBe('low'); expect(row.title).toBe('new durable title');
});
it('a native receipt from a detached session cannot revive a pin cleared during the menu wait', async () => {
  const { ds, worker } = fixture(); ds.session = structuredClone(ds.session);
  const pending = updateCodexCliEffort(ds, 'low');
  store.mutateOwnedSessionsAtomically([ds.session.sessionId], rows => { delete rows.get(ds.session.sessionId)!.modelPin; }, { modelPinWrite: true });
  receipt(worker); expect(await pending).toEqual({ status: 'error' });
  expect(ds.initConfig.reasoningEffort).toBe('high');
  store.init(app); expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toBeUndefined();
});
it.each(['gpt-6-astra', model])('the actual command clears a shadowed pin without interrupting its worker (%s)', async override => {
  const { handleCommand } = await import('../src/core/command-handler.js');
  const { sessionKey } = await import('../src/core/types.js');
  const dispatcher = await import('../src/im/lark/event-dispatcher.js');
  vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);
  const { ds, worker } = fixture(); ds.spawnModelOverride = override;
  const root = ds.session.rootMessageId;
  const deps: any = { activeSessions: new Map([[sessionKey(root, app), ds]]), sessionReply: vi.fn(async () => 'reply') };
  await handleCommand('/modelpin', root, { senderId: 'owner', content: '/modelpin --follow-bot', msgType: 'text' } as any, deps, app);
  expect(ds.session.modelPin).toBeUndefined(); expect(worker.send).not.toHaveBeenCalled(); expect(worker.kill).not.toHaveBeenCalled();
  expect(ds.spawnModelOverride).toBe(override);
  store.init(app); expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toBeUndefined();
});

it('/modelpin judges a Codex level against the bot runtime\'s live catalogue', async () => {
  const { handleCommand } = await import('../src/core/command-handler.js');
  const { sessionKey } = await import('../src/core/types.js');
  const { clearCodexServiceTierCatalogCache } = await import('../src/services/codex-service-tier-catalog.js');
  const dispatcher = await import('../src/im/lark/event-dispatcher.js');
  vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);
  // Fake `codex debug models`: gpt-6.3-sol stands for a model the static table
  // has no row for, so only the catalogue can vouch for ultra.
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const catalog = (levels: string[]) => writeFileSync(join(bin, 'catalog.json'), JSON.stringify({ models: [{
    slug: 'gpt-6.3-sol', visibility: 'list', service_tiers: [], supported_reasoning_levels: levels.map(effort => ({ effort })) }] }));
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = debug ] && [ "$2" = models ]; then cat "$(dirname "$0")/catalog.json"; exit 0; fi\nexit 1\n');
  chmodSync(join(bin, 'codex'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  try {
    const { ds } = fixture(); ds.worker = null;
    const root = ds.session.rootMessageId;
    const deps: any = { activeSessions: new Map([[sessionKey(root, app), ds]]), sessionReply: vi.fn(async () => 'reply') };
    const pin = (content: string) => handleCommand('/modelpin', root, { senderId: 'owner', content, msgType: 'text' } as any, deps, app);
    catalog(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']); clearCodexServiceTierCatalogCache();
    await pin('/modelpin gpt-6.3-sol ultra');
    expect(ds.session.modelPin).toMatchObject({ model: 'gpt-6.3-sol', effort: 'ultra' });
    catalog(['low', 'medium', 'high', 'xhigh']); clearCodexServiceTierCatalogCache();
    await pin('/modelpin gpt-6.3-sol max');
    expect(ds.session.modelPin).toMatchObject({ model: 'gpt-6.3-sol', effort: 'ultra' });
    expect(deps.sessionReply).toHaveBeenLastCalledWith(root, expect.stringContaining('不支持推理强度 max'), undefined, app, undefined);
    // Re-pinning the same model without a level keeps the level it was pinned
    // with, even when no catalogue is at hand now (command and card alike).
    await pin('/modelpin gpt-6.3-sol');
    expect(ds.session.modelPin).toMatchObject({ model: 'gpt-6.3-sol', effort: 'ultra' });
    expect(writeSessionModelPin(ds, { model: 'gpt-6.3-sol', source: 'card', setBy: 'owner', setAt: new Date().toISOString() })).toBe(true);
    expect(ds.session.modelPin).toMatchObject({ model: 'gpt-6.3-sol', effort: 'ultra' });

    // A session frozen with a Codex profile launches through that profile's
    // provider: the bare catalogue cannot vouch for it, whatever the bot says now.
    const { ds: profiled } = fixture(); profiled.worker = null; profiled.session.codexProfile = 'work';
    deps.activeSessions.set(sessionKey(profiled.session.rootMessageId, app), profiled);
    catalog(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']); clearCodexServiceTierCatalogCache();
    await handleCommand('/modelpin', profiled.session.rootMessageId, { senderId: 'owner', content: '/modelpin gpt-6.3-sol ultra', msgType: 'text' } as any, deps, app);
    expect(profiled.session.modelPin).toMatchObject({ model, effort: 'high' });
  } finally {
    vi.unstubAllEnvs(); clearCodexServiceTierCatalogCache();
  }
});

it('shows the current TraeX topic selection separately from a waiting model pin', async () => {
  const { resolveSessionModelPinView } = await import('../src/core/session-model.js');
  const { topicReasoningControl } = await import('../src/core/worker-pool.js');
  const { ds } = fixture('traex');
  ds.session.modelPin.model = 'gpt-5.4'; ds.activeModel = ds.initConfig.model = 'gpt-5.2';
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(setTopicReasoningEffort(ds, 'low')).toBe('saved');
  expect(topicReasoningControl(ds)?.selected).toBe('low');
  const note = resolveSessionModelPinView(ds, bot)?.pendingEffortNote;
  for (const value of ['gpt-5.2', 'low', 'gpt-5.4', 'high']) expect(note).toContain(value);
  expect(ds.session.modelPin.effort).toBe('high');
});

it('does not describe a retained tier-model effort as the current pin-note selection', () => {
  // R4-P3: current model is a tier id that encodes the level and launches without
  // --effort; the retained session medium must not appear as the active choice.
  const base = {
    session: {
      cliId: 'antigravity' as const,
      reasoningEffort: 'medium',
      modelPin: { model: 'gemini-4-neon', effort: 'high', source: 'card', setBy: 'owner', setAt: new Date().toISOString() },
    },
  } as any;
  const tierDs = { ...base, activeModel: 'gemini-4-neon-high' } as any;
  expect(resolveSessionModelPinView(tierDs, { cliId: 'antigravity' } as any)?.pendingEffortNote).toBeUndefined();

  // Positive control: on a different effort-capable base current model the
  // retained level is still reported as the current selection alongside the pin.
  const baseDs = { ...base, activeModel: 'gemini-4-carbon' } as any;
  const note = resolveSessionModelPinView(baseDs, { cliId: 'antigravity' } as any)?.pendingEffortNote;
  expect(note).toContain('medium');
  expect(note).toContain('high');
});

it.each([
  ['ds.adoptedFrom', (ds: any) => { ds.adoptedFrom = { source: 'external' }; }],
  ['session.adoptedFrom', (ds: any) => { ds.session.adoptedFrom = { source: 'external' }; }],
  ['initConfig.adoptMode', (ds: any) => { ds.initConfig.adoptMode = true; }],
  ['session.existingAppServerEndpoint', (ds: any) => { ds.session.existingAppServerEndpoint = 'ws://app-server.example:1234'; }],
])('refuses to set a pin in an adopted session (%s) but still allows clearing', (_name, mark) => {
  const { ds } = fixture();
  mark(ds);
  expect(() => writeSessionModelPin(ds, { model: 'gpt-6-astra', source: 'command', setBy: 'owner', setAt: new Date().toISOString() })).toThrow(/adopt|接管/);
  expect(ds.session.modelPin.model).toBe(model);
  // Read and write sides agree on every shape: the stored pin is suspended, not active.
  expect(resolveSessionModelPinView(ds, bot)?.active).toBe(false);
  expect(resolveSessionModelPinView(ds, bot)?.inactiveReason).toContain('接管');
  store.init(app);
  expect(store.getOwnedSession(ds.session.sessionId)?.modelPin?.model).toBe(model);
  expect(writeSessionModelPin(ds, undefined)).toBe(true);
  expect(ds.session.modelPin).toBeUndefined();
});

it('keeps a remote Codex viewer from offering or changing the parked topic effort', async () => {
  const { ds, worker } = fixture('codex');
  ds.session.existingAppServerEndpoint = 'ws://localhost:9912';
  store.updateSession(ds.session);
  const before = store.getSessionFresh(ds.session.sessionId);
  expect(sessionReasoningControl(ds)).toBeUndefined();
  expect(setSessionReasoningEffort(ds, 'medium')).toBe('unsupported');
  expect(await updateCodexCliEffort(ds, 'medium', 10)).toMatchObject({ status: 'unavailable' });
  expect(worker.send).not.toHaveBeenCalled();
  expect(store.getSessionFresh(ds.session.sessionId)).toEqual(before);
});

it.each(['codex-app', 'traex'])('%s keeps controls unavailable on a traditionally adopted pane', async cliId => {
  const { ds, worker } = fixture(cliId);
  ds.initConfig.adoptMode = true;
  if (cliId === 'traex') {
    ds.activeModel = 'gpt-5.4';
    expect(setTopicReasoningEffort(ds, 'low')).toBe('unsupported');
  } else {
    expect(await updateCodexAppEffort(ds, 'low')).toMatchObject({ status: 'unavailable' });
  }
  expect(worker.send).not.toHaveBeenCalled();
  expect(store.getSessionFresh(ds.session.sessionId)?.modelPin?.effort).toBe('high');
});

it.each(['codex', 'codex-app'])('%s discards a native receipt after the session is shared', async cliId => {
  const { ds, worker } = fixture(cliId);
  const update = cliId === 'codex' ? updateCodexCliEffort : updateCodexAppEffort;
  const pending = update(ds, 'low', 1000);
  ds.session.existingAppServerEndpoint = 'ws://localhost:9912';
  store.updateSession(ds.session);
  const before = store.getSessionFresh(ds.session.sessionId);
  receipt(worker, cliId === 'codex' ? 'codex_cli_effort_result' : 'codex_app_effort_result');
  expect(await pending).toEqual({ status: 'error' });
  expect(ds.initConfig.reasoningEffort).toBe('high');
  expect(store.getSessionFresh(ds.session.sessionId)).toEqual(before);
});

it('a pin already stored when a shared adopt begins stays on the row but is suspended from launch, view and respawn', () => {
  const { ds } = fixture();
  ds.session.modelPin.effort = 'medium';
  store.updateSession(ds.session, { modelPinWrite: true });
  // Adopt arrives AFTER the pin (both traditional pane and --remote viewer shapes).
  ds.session.adoptedFrom = { source: 'external' };
  expect(__testOnly_sessionAgentConfig(ds, bot)).toMatchObject({ model: bot.model, reasoningEffort: 'high' });
  ds.session.adoptedFrom = undefined;
  ds.session.existingAppServerEndpoint = 'ws://app-server.example:1234';
  const cfg = __testOnly_sessionAgentConfig(ds, bot);
  expect(cfg.model).toBe(bot.model); expect(cfg.reasoningEffort).toBe('high');
  expect(latestPinEffortForRespawn(ds)).toEqual({ reasoningEffort: 'high' });
  // An incomplete binding cannot restart. A verified viewer resumes without any launch overrides.
  expect(requestSessionRestart(ds, { source: 'slash', notify: async () => {} })?.startFailure).toBeDefined();
  expect(ds.worker.send).not.toHaveBeenCalled();
  ds.session.cliSessionId = 'thread-id';
  Object.assign(ds.initConfig, { cliSessionId: ds.session.cliSessionId, existingAppServerEndpoint: ds.session.existingAppServerEndpoint });
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  const restart = ds.worker.send.mock.calls.at(-1)[0];
  expect(restart).toMatchObject({ type: 'restart', reason: 'operator' });
  expect(restart).not.toHaveProperty('model');
  expect(restart).not.toHaveProperty('reasoningEffort');
  const view = resolveSessionModelPinView(ds, bot);
  expect(view).toMatchObject({ active: false, launchModel: bot.model, launchEffort: 'high' });
  expect(view?.inactiveReason).toContain('接管');
  // The durable pin is untouched; ending the adopt reactivates it without a rewrite.
  store.init(app); expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toMatchObject({ model, effort: 'medium' });
  delete ds.session.existingAppServerEndpoint;
  delete ds.initConfig.existingAppServerEndpoint;
  expect(__testOnly_sessionAgentConfig(ds, bot)).toMatchObject({ model, reasoningEffort: 'medium' });
  expect(resolveSessionModelPinView(ds, bot)?.active).toBe(true);
});

it('#5300 preserves antigravityEffortClearedForRespawn when restart IPC fails and re-asserts effort on retry', () => {
  const { ds, worker } = agyNoPinFixture('medium');
  bot.model = 'gemini-3.1-pro-low-thinking';
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({
    type: 'restart',
    model: 'gemini-3.1-pro-low-thinking',
    reasoningEffort: null,
  });
  expect(ds.antigravityEffortClearedForRespawn).toBe(true);

  // Simulate restart IPC failure when switching back to an effort-capable model.
  __testOnly_resetRestartCoordinator();
  ds.workerReady = true;
  ds.cliReady = true;
  bot.model = 'gemini-4-neon';
  worker.send.mockImplementationOnce(() => {
    throw new Error('ipc channel closed');
  });
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  expect(ds.antigravityEffortClearedForRespawn).toBe(true);

  // Retry succeeds and still re-asserts the durable row's reasoningEffort.
  __testOnly_resetRestartCoordinator();
  ds.workerReady = true;
  ds.cliReady = true;
  requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({
    type: 'restart',
    model: 'gemini-4-neon',
    reasoningEffort: 'medium',
  });
  expect(ds.antigravityEffortClearedForRespawn).toBe(false);
});

it('queues Antigravity effort without interrupting work and delivers it on restart and cold resume', () => {
  const { ds, worker } = agyNoPinFixture();
  bot.model = ds.activeModel;
  ds.lastScreenStatus = 'working';
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  expect(worker.send).not.toHaveBeenCalled();
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
  ds.lastScreenStatus = 'idle';
  requestSessionRestart(ds, { source: 'card', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'restart', reasoningEffort: 'low' });
  const row = store.getOwnedSession(ds.session.sessionId)!;
  expect(__testOnly_sessionAgentConfig({ ...ds, worker: null, session: row }, bot).reasoningEffort).toBe('low');
  bot.model = 'gemini-3.1-pro-low-thinking';
  expect(sessionReasoningControl(ds)).toBeUndefined();
});

it('shows the Codex App receipt before the next execution without overriding current runtime facts', async () => {
  const { ds, worker } = fixture('codex-app');
  writeSessionModelPin(ds, undefined);
  ds.activeModel = ds.initConfig.model = ds.session.model = undefined;
  expect(getDaemonStreamingCardUsageSnapshot(ds, 'codex-app').reasoningControl?.inline?.cli).toBe('codex-app');
  const update = updateCodexAppEffort(ds, 'low');
  expect(sessionReasoningControl(ds)?.selected).toBe('high');
  receipt(worker, 'codex_app_effort_result');
  expect((await update).status).toBe('future_only');
  expect(sessionReasoningControl(ds)?.selected).toBe('low');
  expect(ds.activeReasoningEffort).toBe('high');
});

it('recovers an existing Codex App thread for both footers without borrowing another thread or overriding live data', () => {
  const { ds } = fixture('codex-app');
  writeSessionModelPin(ds, undefined);
  ds.activeModel = ds.initConfig.model = ds.session.model = undefined;
  ds.activeReasoningEffort = ds.initConfig.reasoningEffort = ds.session.reasoningEffort = undefined;
  ds.session.cliSessionId = 'one';
  vi.stubEnv('CODEX_HOME', dir);
  try {
    const db = openDatabaseSyncNow(join(dir, 'state_5.sqlite'))!;
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, model TEXT, reasoning_effort TEXT); INSERT INTO threads VALUES('one','gpt-6.2-sol','high')");
    db.close();
    const card = () => getDaemonStreamingCardUsageSnapshot(ds, 'codex-app');
    expect(card().reasoningControl).toMatchObject({ selected: 'high', inline: { model: 'gpt-6.2-sol' } });
    expect(getDaemonReplyCardUsageSnapshot(ds, 'codex-app')).toMatchObject({ model: 'gpt-6.2-sol', reasoningEffort: 'high' });
    ds.session.cliSessionId = 'two';
    expect(card().model).toBeUndefined();
    ds.session.cliSessionId = 'one';
    ds.activeModel = 'different';
    expect(card().reasoningEffort).toBeUndefined();
    expect(card().model).toBe('different');
  } finally { vi.unstubAllEnvs(); }
});

it('retires a future-only receipt once a live Codex App setting supersedes it', async () => {
  const { ds, worker } = fixture('codex-app');
  writeSessionModelPin(ds, undefined);
  ds.session.workerGeneration = ds.workerGeneration;
  const update = updateCodexAppEffort(ds, 'low');
  receipt(worker, 'codex_app_effort_result');
  expect((await update).status).toBe('future_only');
  const onRuntime = loadWorkerPoolMessageHandlers(['active_runtime'], {
    ds, worker, workerGeneration: ds.workerGeneration, effectiveCliId: 'codex-app',
    scheduleActiveRuntimePatch: vi.fn(),
  });
  onRuntime({ type: 'active_runtime', model, reasoningEffort: 'high', seeded: true });
  expect(sessionReasoningControl(ds)?.selected).toBe('low');
  for (const effort of ['low', 'medium', 'high']) {
    onRuntime({ type: 'active_runtime', model, reasoningEffort: effort });
    expect(sessionReasoningControl(ds)?.selected).toBe(effort);
  }
});

it('settles Antigravity pending effort on the correlated successful in-place restart', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
  const restart = requestAgyRestart(ds, worker);
  expect(restart).toMatchObject({ reasoningEffort: 'low' });
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.initConfig.reasoningEffort).toBe('low');
  expect(ds.activeReasoningEffort).toBe('low');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: false });
});

it('keeps Antigravity effort pending when the restart was rejected before effect', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'failed', untouched: true });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.initConfig.reasoningEffort).toBe('medium');
  expect(ds.activeReasoningEffort).toBe('medium');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
});

it('does not overwrite a newer Antigravity runtime observation with an older restart snapshot', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'high' });
  await vi.waitFor(() => expect(ds.activeReasoningEffort).toBe('high'));
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.initConfig.reasoningEffort).toBe('low');
  expect(ds.activeReasoningEffort).toBe('high');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
});

it('preserves a same-value live Antigravity observation that arrives during restart', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' });
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.initConfig.reasoningEffort).toBe('low');
  expect(ds.activeReasoningEffort).toBe('medium');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
});

it('does not mistake a historical Antigravity seed for a newer live observation', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'medium', seeded: true });
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.activeReasoningEffort).toBe('low');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: false });
});

it('aligns Antigravity effort after a different-value historical seed', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'high', seeded: true });
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.activeReasoningEffort).toBe('low');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: false });
});

it('preserves a live Antigravity observation that follows a different-value seed', async () => {
  const { ds, worker } = wireAgyRestart();
  expect(setSessionReasoningEffort(ds, 'low')).toBe('saved');
  const restart = requestAgyRestart(ds, worker);
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'high', seeded: true });
  worker.emit('message', { type: 'active_runtime', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' });
  worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
  await vi.waitFor(() => expect(ds.workerReady).toBe(true));
  expect(ds.activeReasoningEffort).toBe('medium');
  expect(sessionReasoningControl(ds)).toMatchObject({ selected: 'low', pending: true });
});

it('distinguishes a Codex App pin from defaults on cold launch, restart and unpin', () => {
  const { ds, worker } = fixture('codex-app');
  expect(__testOnly_sessionAgentConfig(ds, bot).codexAppResumePin).toBe('model-effort');
  requestSessionRestart(ds, { source: 'card', notify: async () => {} });
  expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'restart', codexAppResumePin: 'model-effort' });
  __testOnly_resetRestartCoordinator();
  ds.spawnModelOverride = model;
  expect(latestPinEffortForRespawn(ds).codexAppResumePin).toBeNull();
  delete ds.spawnModelOverride;
  writeSessionModelPin(ds, undefined);
  expect(latestPinEffortForRespawn(ds).codexAppResumePin).toBeNull();
  expect(__testOnly_sessionAgentConfig(ds, bot).codexAppResumePin).toBeUndefined();
});

it('downgrades the Codex App resume marker to model-only when a historical pinned effort is unsupported', () => {
  // P2 regression: a persisted pin whose effort the resolved model cannot keep
  // (e.g. older state) must not advertise model-effort while the effective
  // launch effort is dropped. The model still applies on resume; the native
  // effort is preserved and the pin view carries the downgrade note.
  const { ds } = fixture('codex-app');
  // Simulate a legacy/upgrade row that current write validation would reject:
  // persist it straight to the store so config resolution reloads it.
  ds.session.modelPin = {
    model: 'gpt-5.6-luna', effort: 'ultra', source: 'command', setBy: 'owner', setAt: '2026-11-01T00:00:00Z',
  };
  ds.session.reasoningEffort = undefined;
  if (ds.initConfig) ds.initConfig.reasoningEffort = undefined;
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(__testOnly_sessionAgentConfig(ds, bot).codexAppResumePin).toBe('model');
  expect(latestPinEffortForRespawn(ds).codexAppResumePin).toBe('model');
  const pinView = resolveSessionModelPinView(ds, bot);
  expect(pinView?.effortDowngradeNote).toBeTruthy();
  // The card renders the generated note verbatim; assert inclusion of the
  // dynamic note rather than pinning its Chinese wording.
  expect(modelPinText(pinView)).toContain(pinView!.effortDowngradeNote);
  // A keepable explicit effort still advertises model-effort.
  ds.session.modelPin = {
    model: 'gpt-5.6-luna', effort: 'high', source: 'command', setBy: 'owner', setAt: '2026-11-01T00:00:00Z',
  };
  store.updateSession(ds.session, { modelPinWrite: true });
  expect(__testOnly_sessionAgentConfig(ds, bot).codexAppResumePin).toBe('model-effort');
});
