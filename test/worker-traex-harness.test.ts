import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { config } from '../src/config.js';
import * as store from '../src/services/session-store.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { traexCapacityQueuePosition, traexCapacityQueueVisible, traexModelProgressVisible, traexQueuedTypeAheadVisible } from '../src/adapters/cli/traex.js';
import { isTerminalColorQueryOnly } from '../src/core/terminal-color-query.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { ProgramStatusFramingStream } from '../src/utils/program-status-parser.js';
import { classifyStuckPage, StuckDetector } from '../src/utils/stuck-detector.js';
import { createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { drainTraexRollout, readLatestTraexRuntime } from '../src/services/traex-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { planBridgeTurnRecovery } from '../src/services/bridge-turn-journal.js';
import { splitCodexEventsByCutoff } from '../src/services/codex-transcript.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import {
  TraexAutoModelController,
  traexAutoModelPolicyKey,
  TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
  TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
  validTraexAutoModelRuntime,
} from '../src/services/traex-auto-model.js';
import { TRAEX_MODEL_ACCESS_ERROR_CODE } from '../src/services/traex-model-access.js';
import { TRAEX_QUOTA_ERROR_CODE } from '../src/services/traex-quota.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import type { TraexModelPoolPruneResult } from '../src/services/traex-model-pool-prune.js';

describe('TRAE output-side color polling', () => {
  const QUERY = '\x1b]11;?\x1b\\';
  const COMPOSER = [
    '──────────────────────────────────────────────────────────',
    '❯ Ask TRAE CLI to do anything',
    '──────────────────────────────────────────────────────────',
    '  GPT-6-Astra · /tmp/test · Context —',
    '  ☢ Full Access · ? for shortcuts · ← for agents',
  ].join('\n');

  const detectors: IdleDetector[] = [];
  afterEach(() => { for (const d of detectors.splice(0)) d.dispose(); vi.useRealTimers(); });

  function colorHarness(cliId = 'traex') {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const detector = new IdleDetector(createTraexAdapter('/bin/true'));
    detectors.push(detector);
    const idle = vi.fn();
    detector.onIdle(idle);
    const relay = vi.fn();
    const scope: Record<string, any> = {
      lastInitConfig: { cliId }, isTerminalColorQueryOnly,
      splitCodexAppControl: (data: string) => data,
      backendScreenRevision: 0, lastPtyActivityAtMs: 0, lastPtyOutputAtMs: 0,
      maybeReportDeferredTopicMaterialization: vi.fn(), maybeCaptureKiroSessionId: vi.fn(),
      maybeReportPiInstallChange: vi.fn(), captureWorkflowTranscript: vi.fn(),
      observeAntigravityWorkingData: vi.fn(),
      spawnArgvNeedsWorkingSeed: false,
      renderer: { write: vi.fn(), rawSnapshot: () => COMPOSER },
      refreshHookReviewInputHold: vi.fn(),
      isTmuxMode: true, isPipeMode: true, usesHerdrSnapshotWebHistory: () => false,
      ALT_ENTER_RE: /\x1b\[\?1049h/g, ALT_EXIT_RE: /\x1b\[\?1049l/g,
      altBufferActive: false, scrollback: '', MAX_SCROLLBACK: 100_000,
      wsClients: new Set([{ readyState: 1, send: relay }]), WebSocket: { OPEN: 1 },
      handleVisibleStartupInteraction: () => false,
      switchConfirmGuard: { isArmed: () => false }, btwCaptureGuard: { isArmed: () => false },
      ptyOutputGeneration: { observe: vi.fn() }, ptyOutputSeenThisSpawn: false,
      idleDetector: detector, observeRestoredStartupHistory: vi.fn(),
    };
    const feed = loadWorkerFunction<(data: string) => void>('handlePtyDataChunk', scope);
    return { scope, detector, idle, relay, feed };
  }

  it('preserves real renderer/relay bytes without starving idle or viewport quiet evidence', async () => {
    const h = colorHarness();
    h.feed(COMPOSER);
    const revision = h.scope.backendScreenRevision;
    const lastDraw = h.scope.lastPtyOutputAtMs;
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      h.feed(QUERY);
    }
    expect(h.idle).toHaveBeenCalledTimes(1);
    expect(h.detector.isIdleNow()).toBe(true);
    expect(h.scope.backendScreenRevision).toBe(revision);
    expect(h.scope.lastPtyOutputAtMs).toBe(lastDraw);
    expect(h.scope.lastPtyActivityAtMs).toBe(Date.now());
    expect(h.scope.ptyOutputGeneration.observe).toHaveBeenCalledTimes(1);
    expect(h.relay.mock.calls.flat()).toEqual([COMPOSER, ...Array(7).fill(QUERY)]);
    expect(h.scope.renderer.write.mock.calls.flat()).toEqual([COMPOSER, ...Array(7).fill(QUERY)]);
    expect(h.scope.scrollback).toBe(COMPOSER + QUERY.repeat(7));
  });

  it('never manufactures ready evidence from color queries alone', async () => {
    const h = colorHarness();
    for (let i = 0; i < 7; i++) { h.feed(QUERY); await vi.advanceTimersByTimeAsync(1000); }
    expect(h.idle).not.toHaveBeenCalled();
    expect(h.scope.ptyOutputSeenThisSpawn).toBe(false);
  });

  it.each(['working', 'blocked'] as const)('does not override native %s authority', async state => {
    const h = colorHarness();
    h.detector.reset({ inputCycle: true });
    h.detector.observeProgramStatus({ state });
    h.feed(COMPOSER);
    for (let i = 0; i < 7; i++) { h.feed(QUERY); await vi.advanceTimersByTimeAsync(1000); }
    expect(h.idle).not.toHaveBeenCalled();
    expect(h.detector.programStatusHeldBusy()).toBe(true);
    expect(h.detector.lastProgramStatusReport()).toBe(state);
  });

  it.each([
    QUERY + 'draft', '\x1b[2J', '\x1b]11;rgb:ffff/ffff/ffff\x07', '\x1b]11;?',
  ])('retains revision and quiet-window fences for %j', async data => {
    const h = colorHarness();
    h.feed(COMPOSER);
    for (let i = 0; i < 7; i++) { await vi.advanceTimersByTimeAsync(1000); h.feed(data); }
    expect(h.idle).not.toHaveBeenCalled();
    expect(h.scope.backendScreenRevision).toBe(8);
    expect(h.scope.lastPtyOutputAtMs).toBe(Date.now());
  });

  it('leaves other CLI output policy unchanged', async () => {
    const h = colorHarness('claude-code');
    h.feed(COMPOSER);
    for (let i = 0; i < 7; i++) { await vi.advanceTimersByTimeAsync(1000); h.feed(QUERY); }
    expect(h.idle).not.toHaveBeenCalled();
    expect(h.scope.backendScreenRevision).toBe(8);
    expect(h.scope.lastPtyOutputAtMs).toBe(Date.now());
    expect(h.relay).toHaveBeenCalledTimes(8);
  });

  it.each([
    { cli: 'traex', chunk: '\x1b]11;?\x07', blocked: true },
    { cli: 'traex', chunk: '\x1b]11;?\x07tool is still running', blocked: false },
    { cli: 'traex', chunk: '\x1b]11;?', blocked: false },
    { cli: 'codex', chunk: '\x1b]11;?\x07', blocked: false },
  ])('separates live terminal bytes from progress on $cli (blocked=$blocked)', ({ cli, chunk, blocked }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
    const send = vi.fn();
    const noop = () => {};
    const scope = {
      lastInitConfig: { cliId: cli }, isTerminalColorQueryOnly,
      splitCodexAppControl: (value: string) => value,
      lastPtyActivityAtMs: 0, lastPtyProgressAtMs: 0, backendScreenRevision: 0,
      maybeReportDeferredTopicMaterialization: noop, maybeCaptureKiroSessionId: noop, maybeReportPiInstallChange: noop,
      captureWorkflowTranscript: noop, observeAntigravityWorkingData: noop, spawnArgvNeedsWorkingSeed: false,
      renderer: null, refreshHookReviewInputHold: noop, isTmuxMode: true, isPipeMode: false,
      handleVisibleStartupInteraction: () => true,
      config: { stuckDetector: { enabled: true, timeoutMs: 16_000 } }, stopStuckDetector: noop, stuckDetector: null as StuckDetector | null,
      classifyStuckPage,
      StuckDetector, adapterRendersCodexFamilyStuckPages: () => true, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      isPromptReady: false, tuiPromptBlocking: false, USAGE_LIMIT_OUTPUT_ACTIVE_WINDOW_MS: 15_000,
      lastAnalyzerSnapshot: readFileSync('test/fixtures/stuck-pages/traex-0.213.1-hooks-startup-menu.txt', 'utf8'),
      log: noop, send, stuckDetectorWarning: (ms: number, match: string) => ({ type: 'stuck_warning', match }),
    };
    const onChunk = loadWorkerFunction<(data: string) => void>('handlePtyDataChunk', scope);
    const isOutputActive = loadWorkerFunction<() => boolean>('isOutputActivelyProgressing', scope);
    const limits = createUsageLimitTracker({ isRateKindSuppressed: () => false, isOutputActive });
    loadWorkerFunction('startStuckDetector', scope)();
    try {
      onChunk('initial screen');
      scope.stuckDetector!.arm();
      for (let second = 0; second < 16; second++) {
        onChunk(chunk);
        vi.advanceTimersByTime(1000);
      }
      expect(Date.now() - scope.lastPtyActivityAtMs).toBe(1000);
      expect(send.mock.calls).toHaveLength(blocked ? 1 : 0);
      expect(limits.classify("You've hit your usage limit. Try again at 10:36 PM.", 'working').status)
        .toBe(blocked ? 'limited' : 'working');
    } finally { scope.stuckDetector?.dispose(); }
  });

  it('keeps status frames and full screen replacements active after the screen went quiet', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
    const scope = {
      lastPtyActivityAtMs: 0, lastPtyProgressAtMs: 0, USAGE_LIMIT_OUTPUT_ACTIVE_WINDOW_MS: 15_000,
      programStatusStream: new ProgramStatusFramingStream(), lastInitConfig: { cliId: 'traex', adoptMode: true },
      backend: { write: vi.fn() }, log: vi.fn(), traexQuestionBlockReported: () => false,
      backendScreenRevision: 0, isWorkflowWorker: () => false, refreshHookReviewInputHold: vi.fn(),
      maybeReportDeferredTopicMaterialization: vi.fn(), maybeCaptureKiroSessionId: vi.fn(), maybeReportPiInstallChange: vi.fn(),
    };
    const active = loadWorkerFunction<() => boolean>('isOutputActivelyProgressing', scope);
    const onData = loadWorkerFunction<(data: string) => void>('onPtyData', scope);
    const onResync = loadWorkerFunction<(screen: string) => Promise<void>>('onBackendScreenResync', scope);
    for (const frame of ['\x1b]7501;?\x07', '\x1b]7501;state=idle\x07']) {
      vi.advanceTimersByTime(16_000);
      expect(active()).toBe(false);
      onData(frame);
      expect(active()).toBe(true);
    }
    expect(scope.backend.write).toHaveBeenCalledWith('\x1b]7501;?\x1b\\');
    vi.advanceTimersByTime(16_000);
    expect(active()).toBe(false);
    await onResync('fresh screen after reconnect');
    expect(active()).toBe(true);
  });
});

describe('TraeX initial baseline across resumed PID discovery', () => {
  it.each([false, true])('keeps a live turn written before resumed PID discovery, with mark cursor=%s', cursorKnown => {
    const dir = mkdtempSync(join(tmpdir(), 'traex-initial-baseline-'));
    try {
      const path = join(dir, 'rollout-00000000-0000-7000-8000-000000000001.jsonl');
      const now = 946684900000;
      const event = (at: number, payload: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload }) + '\n';
      writeFileSync(path, event(now - 60000, { type: 'user_message', message: 'Old question', turn_id: 'old' })
        + event(now - 59000, { type: 'task_complete', turn_id: 'old', last_agent_message: 'Old answer', completed_at: (now - 59000) / 1000 }));
      const queue = new CodexBridgeQueue(() => now);
      queue.mark('om_live', 'New question', now, undefined,
        cursorKnown ? { jsonlPath: path, offsetAtMark: baselineJsonlCursor(path).newOffset } : undefined);
      appendFileSync(path, event(now, { type: 'user_message', message: 'New question', turn_id: 'new' })
        + event(now + 1000, { type: 'task_complete', turn_id: 'new', last_agent_message: 'New answer', completed_at: (now + 1000) / 1000 }));
      const scope: Record<string, any> = {
        lastInitConfig: { cliId: 'traex', adoptMode: false }, backend: {}, lastSpawnEffectiveResume: true,
        structuredBridgeIs: (id: string) => id === 'traex', bridgeSpecFor: () => undefined, codexBridgeRolloutPath: undefined,
        traexBridgePidProbeLastMs: 0, TRAEX_BRIDGE_PID_PROBE_INTERVAL_MS: 5000,
        currentTraexObservedPid: () => 10, traexSessionIdFromRolloutPath: () => 'owned',
        findTraexRolloutByPid: () => ({ path, cliSessionId: 'owned' }), noteTraexProcessFileSource: vi.fn(), persistCliSessionId: vi.fn(),
        codexBridgeNotifyCliSessionId: vi.fn(), codexBridgePendingSessionId: undefined,
        log: vi.fn(), nativeSessionForkPending: () => false, codexSubagentLimitTracker: { clear() {} },
        existsSync, statSync, scanRestartInterruption: vi.fn(), structuredBridgeJournalPath: () => undefined,
        codexAdoptJournalPath: () => undefined, baselineJsonlCursor, publishActiveRuntime: vi.fn(),
        readLatestTraexRuntime, fsWatch: () => ({ close() {} }), codexBridgeStartTimer: vi.fn(),
        checkpointStructuredBridgeRecovery: vi.fn(), codexBridgeQueue: queue, planBridgeTurnRecovery,
        splitCodexEventsByCutoff, structuredBridgeIngestPath: drainTraexRollout,
        emitReadyCodexTurns: vi.fn(), idleDetector: { fireIdle: vi.fn() },
      };
      scope.codexBridgeAttach = loadWorkerFunction('codexBridgeAttach', scope);
      loadWorkerFunction<() => void>('maybeFollowTraexSessionRotationViaPid', scope)();
      expect(scope.codexBridgeOffset).toBe(statSync(path).size);
      expect(queue.drainEmittable()).toEqual([expect.objectContaining({ turnId: 'om_live', finalText: 'New answer' })]);
      expect(scope.codexBridgeNotifyCliSessionId).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('TraeX model access persistence and SessionStore sync', () => {
  const appId = 'model-access-persistence';
  const models = ['first', 'second', 'third'];
  const policy = { enabled: true as const, models, queueTimeoutMs: 5000 };
  let root: string;
  let originalDataDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'model-access-store-'));
    originalDataDir = config.session.dataDir;
    config.session.dataDir = join(root, 'data');
    store.init(appId);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-06T00:00:00Z'));
  });
  afterEach(() => {
    store.init('model-access-detached', { owner: false });
    config.session.dataDir = originalDataDir;
    vi.useRealTimers();
    readdirSync(root);
    rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const session = store.createSession('oc_test', 'om_test', 'isolated model access persistence');
    session.cliId = 'traex'; session.cliSessionId = 'native'; store.updateSession(session);
    const pool = new TraexAutoModelController(policy); pool.beginTurn('turn');
    const authority = new ActiveTurnAuthority(); authority.reserve({ turnId: 'turn' }); authority.markStarted({ turnId: 'turn' });
    const tracker = new InflightInputTracker(); tracker.onWrite({ content: 'original', turnId: 'turn' });
    let resolve!: (value: any) => void;
    const query = new Promise<any>(done => { resolve = done; });
    const scope: Record<string, any> = {
      inputDeliveryEvidence: new InputDeliveryEvidenceTracker(),
      traexAutoModelController: pool, traexAutoModelRuntimeEligible: () => true,
      activeTurnAuthority: authority, inflightInputs: tracker, currentBotmuxTurnId: 'turn', cliSpawnGeneration: 1,
      lastInitConfig: { cliId: 'traex', cliSessionId: 'native', model: models[0] }, backend: {},
      traexAutoModelSwitching: false, cliRestartInProgress: false, isFlushing: false, isPromptReady: false,
      currentInputDeliveryQuarantine: () => null,
      commandLineWritesPending: 0, pendingMessages: [], currentBotmuxCallerOpenId: 'caller',
      currentTraexLoadSnapshot: () => query, currentTraexQuotas: vi.fn(), rememberTraexModelLoadSnapshot: vi.fn(),
      TRAEX_MODEL_ACCESS_ERROR_CODE, TRAEX_QUOTA_ERROR_CODE, TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
      TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT, activeRuntimePublished: false, publishedActiveRuntime: {},
      applyTraexAutoModelSettings: (cfg: any, _controller: unknown, model: string) => { cfg.model = model; },
      restartCliProcess: vi.fn(async () => {}), emitReadyCodexTurns: vi.fn(), idleDetector: { fireIdle: vi.fn() },
      log: vi.fn(), t: (key: string) => key,
      send: (message: any) => {
        if (message.type === 'active_runtime') {
          session.traexAutoModelRuntime = message.traexAutoModelRuntime;
          store.updateSession(session);
        }
      },
    };
    for (const name of ['publishActiveRuntime', 'enqueueTraexAutoModelRecovery', 'executeTraexAutoModelSwitch',
      'notifyTraexModelAccessSwitchActivity', 'holdTraexRecoveryForStop', 'settleStoppedTraexRecovery']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    const turn = { turnId: 'turn', sourceTurnId: 'native-turn', terminalStatus: 'failed', terminalErrorCode: TRAEX_MODEL_ACCESS_ERROR_CODE };
    scope.releaseInputDeliveryQuarantineForStructuredTerminal = loadWorkerFunction('releaseInputDeliveryQuarantineForStructuredTerminal', scope);
    const recover = loadWorkerFunction<(turn: any) => boolean>('recoverTraexQuotaTurn', scope);
    const fresh = () => store.getSessionFresh(session.sessionId)!;
    return { pool, scope, turn, recover, resolve, fresh };
  }
  async function drain() { for (let i = 0; i < 15; i++) await Promise.resolve(); }

  it('writes the refusal to storage before the directory lookup can complete', () => {
    const f = fixture(); expect(f.recover(f.turn)).toBe(true);
    store.init(appId, { owner: false });
    const persisted = f.fresh().traexAutoModelRuntime;
    expect(persisted?.modelAccessRecovery?.blockedModels).toEqual([models[0]]);
    expect(validTraexAutoModelRuntime(policy, persisted, 'native')).toBe(true);
    const restored = new TraexAutoModelController(policy, persisted);
    expect(restored.observeModelAccessFailure('turn', null)).toMatchObject({ toModel: models[1] });
  });

  it('writes actual queue names and ranks before the next directory lookup returns', async () => {
    const f = fixture(); f.recover(f.turn);
    f.resolve({ loads: new Map(models.map((model, index) => [model, index * 10])) }); await drain();
    f.scope.traexAutoModelSwitching = false; f.scope.backend = {};
    Object.assign(f.scope, { cliAdapter: { resolvedBin: 'unused' }, buildSessionChildEnv: () => ({}), botInjectedEnv: () => ({}),
      readTraexModelLoadSnapshot: () => new Promise(() => {}), traexCapacityQueueVisible, traexCapacityQueuePosition,
      traexModelProgressVisible, traexQueuedTypeAheadVisible, flushPending: vi.fn(),
    });
    const observe = loadWorkerFunction<(screen: string) => void>('observeTraexAutoModelCapacity', f.scope);
    const screen = "◆ Queued for capacity (20s • esc to interrupt)\n  └ Too many requests right now. You're in the queue at position 15.\nContext 99% left";
    observe(screen); vi.advanceTimersByTime(1001); observe(screen);
    store.init(appId, { owner: false });
    const persisted = f.fresh().traexAutoModelRuntime;
    expect(persisted?.modelAccessRecovery?.queuedModels).toEqual([models[1]]);
    expect(persisted?.modelAccessRecovery?.queuePositions).toEqual([{ model: models[1], position: 15, atMs: Date.now() }]);
    const restored = new TraexAutoModelController(policy, persisted);
    const next = restored.observeModelAccessFailure('turn', null);
    expect(next).toMatchObject({ toModel: models[2] });
  });

  it('stores stop intent and suppresses recovery in a fresh Worker controller', () => {
    const f = fixture(); f.recover(f.turn); f.scope.holdTraexRecoveryForStop('turn');
    store.init(appId, { owner: false });
    const persisted = f.fresh().traexAutoModelRuntime;
    expect(persisted?.stoppedRecoveryTurnId).toBe('turn');
    const restored = new TraexAutoModelController(policy, persisted);
    expect(restored.recoveryStopped('turn')).toBe(true);
    expect(restored.observeModelAccessFailure('turn', null)).toEqual({ kind: 'none' });
    expect(f.scope.inflightInputs.onCliExit()).toBe(0);
  });
});

describe('TraeX model catalog single-flight, deferred retry, and reconciliation', () => {
  afterEach(() => vi.useRealTimers());

  it('shares the current read and cancels the old helper before querying a replacement generation', async () => {
    const results: Array<(value: null) => void> = [];
    const read = vi.fn(() => new Promise<null>(resolve => results.push(resolve)));
    const scope: Record<string, any> = {
      cliAdapter: { resolvedBin: 'synthetic-native' }, cliSpawnGeneration: 1,
      lastInitConfig: { workingDir: '/synthetic' }, readTraexModelLoadSnapshot: read,
      process: { env: {} }, buildSessionChildEnv: () => ({}), botInjectedEnv: () => ({}),
    };
    const current = loadWorkerFunction<(timeout: number) => Promise<null>>('currentTraexLoadSnapshot', scope);
    const first = current(8_000);
    const shared = current(8_000);
    expect(read).toHaveBeenCalledOnce();
    const firstSignal = (read.mock.calls[0] as any)[0].signal as AbortSignal;
    scope.cliSpawnGeneration = 2;
    const replacement = current(8_000);
    expect(firstSignal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    results[0]!(null);
    expect(await Promise.all([first, shared])).toEqual([null, null]);
    const sharedReplacement = current(8_000);
    expect(read).toHaveBeenCalledTimes(2);
    results[1]!(null);
    expect(await Promise.all([replacement, sharedReplacement])).toEqual([null, null]);
  });

  it('keeps catalog and live-load single-flight channels separate within one generation', async () => {
    const resolvers: Array<(value: any) => void> = [];
    const read = vi.fn(() => new Promise<any>(resolve => resolvers.push(resolve)));
    const scope: Record<string, any> = {
      cliAdapter: { resolvedBin: 'synthetic-native' }, cliSpawnGeneration: 1,
      lastInitConfig: { workingDir: '/synthetic' }, readTraexModelLoadSnapshot: read,
      process: { env: {} }, buildSessionChildEnv: () => ({}), botInjectedEnv: () => ({}),
    };
    const current = loadWorkerFunction<
      (timeout: number, cfg?: any, purpose?: 'catalog' | 'load') => Promise<any>
    >('currentTraexLoadSnapshot', scope);

    const catalog = current(8_000, scope.lastInitConfig, 'catalog');
    const load = current(8_000, scope.lastInitConfig, 'load');
    expect(read).toHaveBeenCalledTimes(2);
    resolvers[0]!({ loads: new Map([['core', 10]]), reasoningEfforts: new Map() });
    resolvers[1]!({ loads: new Map([['core', 80]]), reasoningEfforts: new Map() });
    expect((await catalog).loads.get('core')).toBe(10);
    expect((await load).loads.get('core')).toBe(80);
  });

  it('stops deferred startup catalog retrying after the current model starts working', async () => {
    vi.useFakeTimers();
    const pool = { enabled: true as const, models: ['core'], queueTimeoutMs: 5_000 };
    const controller = new TraexAutoModelController(pool);
    controller.beginTurn('cold');
    const cfg = { traexAutoModel: pool, turnId: 'cold', prompt: 'synthetic' };
    const read = vi.fn(async () => null);
    const scope: Record<string, any> = {
      traexAutoModelController: controller, cliSpawnGeneration: 1, lastInitConfig: cfg, pendingMessages: [],
      traexAutoModelRuntimeEligible: () => true, cliAdapter: {}, backend: undefined,
      currentTraexLoadSnapshot: read, TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS: 8_000,
      send: vi.fn(), t: (key: string) => key, log: vi.fn(),
    };
    const preflight = loadWorkerFunction<any>('preflightTraexAutoModelBeforeSpawn', scope);
    await preflight(cfg, { spawnGeneration: 1, willReattachPersistent: false });
    expect(read).toHaveBeenCalledOnce();
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.log).toHaveBeenCalledWith(expect.stringContaining('retrying in background'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
    scope.backend = {};
    await vi.advanceTimersByTimeAsync(90_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.traexCatalogRetryPending).toBeUndefined();
  });

  const pool = { enabled: true as const, models: ['core', 'retired', 'backup'], queueTimeoutMs: 5_000 };
  const catalog = { catalogModels: new Set(['backup']), loads: new Map(), reasoningEfforts: new Map() };

  function reconcileFixture() {
    vi.useFakeTimers();
    const controller = new TraexAutoModelController(pool);
    controller.beginTurn('turn');
    const cfg = { traexAutoModel: pool };
    let current = true;
    const pending = new Map<string, any>();
    const scope = {
      lastInitConfig: cfg, pendingTraexModelPoolPrunes: pending,
      randomUUID: () => 'synthetic-prune', process: { send: vi.fn() },
      send: vi.fn(), t: (key: string) => key, traexAutoModelPolicyKey,
    };
    const reconcile = loadWorkerFunction<any>('reconcileTraexModelCatalog', scope);
    const done = reconcile(catalog, controller, cfg, () => current, 'turn');
    const reply = (result: TraexModelPoolPruneResult) => {
      const entry = pending.get('synthetic-prune');
      clearTimeout(entry.timeout); pending.delete('synthetic-prune'); entry.resolve(result);
    };
    return { done, cfg, controller, reply, cancel: () => { current = false; } };
  }

  it.each([false, true])('rejects a superseded CAS without adopting manual policy or stale catalog (new policy=%s)', async withConfig => {
    const f = reconcileFixture();
    const before = f.controller.runtimeState('synthetic-native');
    f.reply({
      status: 'superseded', removedModels: [],
      ...(withConfig ? { config: { ...pool, models: ['manual'], queueTimeoutMs: 60_000 } } : {}),
    });
    expect(await f.done).toBe(false);
    expect(f.cfg.traexAutoModel).toBe(pool);
    expect(f.controller.runtimeState('synthetic-native')).toEqual(before);
    expect(f.controller.catalogAdmissionDecision('turn').kind).toBe('none');
  });

  it('discards a commit response after the owning flow is cancelled', async () => {
    const f = reconcileFixture();
    f.cancel();
    f.reply({ status: 'applied', removedModels: ['core', 'retired'], config: { ...pool, models: ['backup'] } });
    expect(await f.done).toBe(false);
    expect(f.cfg.traexAutoModel).toBe(pool);
    expect(f.controller.catalogAdmissionDecision('turn').kind).toBe('none');
  });
});
