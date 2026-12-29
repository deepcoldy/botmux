/**
 * Display-only timer-wait status for Antigravity one-shot `schedule(DurationSeconds)`
 * timers: while one or more one-shot timers remain live, the idle streaming card
 * renders 「⏳ 定时等待中（N） · 可随时输入」 with a non-green waiting header
 * instead of green idle/silent-turn wording, without changing execution capacity,
 * idle suspend, or close-busy semantics.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { t } from '../src/i18n/index.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { SCHEDULED_TIMER_WAIT_TEMPLATE, STREAM_STATUS_TEMPLATE_MAP } from '../src/im/lark/stream-status-palette.js';
import { SessionEventGateway } from '../src/core/session-event-gateway.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { CodexBridgeQueue, codexBridgeEventRolloutOffset } from '../src/services/codex-bridge-queue.js';
import { reconcileAntigravityDaemonHistory } from '../src/services/antigravity-transcript.js';

const mocks = vi.hoisted(() => ({ request: vi.fn(), create: vi.fn(), reply: vi.fn(), patch: vi.fn(), upload: vi.fn() }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {
  request = mocks.request;
  im = { v1: {
    message: { create: mocks.create, reply: mocks.reply, patch: mocks.patch },
    file: { create: mocks.upload },
    chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
  } };
} }));

import {
  initWorkerPool, setActiveSessionsRegistry, getActiveSessionsRegistry, streamCardLabel,
  retireWorkerProcessOnly, suspendWorker, buildStreamingCardJson,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
  __testOnly_setSuspendBackingVerifier,
} from '../src/core/worker-pool.js';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_sessionReply as sessionReply } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';

function parseCard(json: string): { title: string; template: string; closeConfirmBusy: boolean } {
  const card = JSON.parse(json);
  const findCloseValue = (node: any): Record<string, string> | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    if (node.value?.action === 'close') return node.value;
    for (const child of Object.values(node)) {
      const found = Array.isArray(child)
        ? child.map(findCloseValue).find(Boolean)
        : findCloseValue(child);
      if (found) return found;
    }
    return undefined;
  };
  const closeVal = findCloseValue(card);
  return {
    title: card.header.title.content as string,
    template: card.header.template as string,
    closeConfirmBusy: closeVal?.confirm_busy === '1',
  };
}

describe('buildStreamingCard scheduledTimerWait', () => {
  const makeCard = (
    status: 'idle' | 'working' | 'starting',
    label: Parameters<typeof buildStreamingCard>[19],
    locale: 'zh' | 'en' = 'zh',
  ) => parseCard(buildStreamingCard(
    'sid_timer', 'om_root', 'http://127.0.0.1:9999/terminal', 'timer-test', '',
    status, 'antigravity', 'hidden', 'nonce', undefined, false, false, locale,
    undefined, undefined, false, undefined, undefined, undefined, label,
  ));

  it('renders localized timer-wait header with non-green template on idle without blocking close', () => {
    const zh = makeCard('idle', { scheduledTimers: 2, idleLabel: 'silent' }, 'zh');
    expect(zh.title).toContain(t('card.status.scheduled_timer_wait', { count: 2 }, 'zh'));
    expect(zh.title).not.toContain(t('card.status.idle_silent', undefined, 'zh'));
    expect(zh.template).toBe(SCHEDULED_TIMER_WAIT_TEMPLATE);
    expect(zh.template).not.toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
    expect(zh.closeConfirmBusy).toBe(false);

    const en = makeCard('idle', { scheduledTimers: 1 }, 'en');
    expect(en.title).toContain(t('card.status.scheduled_timer_wait', { count: 1 }, 'en'));
    expect(en.template).toBe(SCHEDULED_TIMER_WAIT_TEMPLATE);
    expect(en.closeConfirmBusy).toBe(false);
  });

  it('keeps normal working header/color while a turn is actively running', () => {
    const working = makeCard('working', { scheduledTimers: 1 }, 'zh');
    expect(working.title).toContain(t('card.status.working', undefined, 'zh'));
    expect(working.title).not.toContain('定时等待');
    expect(working.template).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
  });

  it('ignores zero or invalid scheduledTimers counts and falls back to normal idle', () => {
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      const card = makeCard('idle', { scheduledTimers: invalid, idleLabel: 'completed' }, 'zh');
      expect(card.title).toContain(t('card.status.idle_completed', undefined, 'zh'));
      expect(card.template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
    }
  });
});

describe('syncAntigravityOneShotTimersToDaemon & gateway admission', () => {
  it('syncs count changes, skips initial zero, excludes pending kills, retries after send failure, and resets on detach/stop', () => {
    const sent: any[] = [];
    let shouldFailSend = false;
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      structuredBridgeDriverState: undefined,
      antigravityBridgeState: () => scope.structuredBridgeDriverState ?? {},
      lastSyncedAntigravityOneShotTimerCount: undefined,
      send: (msg: any) => {
        if (shouldFailSend) throw new Error('ipc disconnected');
        sent.push(msg);
      },
      log: () => {},
    };
    const sync = loadWorkerFunction<() => void>('syncAntigravityOneShotTimersToDaemon', scope);
    scope.syncAntigravityOneShotTimersToDaemon = sync;

    // Initial zero stays silent.
    sync();
    expect(sent).toEqual([]);

    // Standing cron alone (not in oneShotScheduleTaskIds) stays silent.
    scope.structuredBridgeDriverState = {
      activeDaemonTaskIds: ['cron-1'],
      scheduleDaemonTaskIds: ['cron-1'],
    };
    sync();
    expect(sent).toEqual([]);

    // One-shot timer launches (with duplicate IDs deduped).
    scope.structuredBridgeDriverState = {
      activeDaemonTaskIds: ['cron-1', 't1'],
      scheduleDaemonTaskIds: ['cron-1', 't1'],
      oneShotScheduleTaskIds: ['t1', 't1'],
    };
    sync();
    sync(); // unchanged count deduped
    expect(sent).toEqual([{ type: 'antigravity_oneshot_timers_sync', count: 1 }]);

    // Second timer launches, then send fails -> dedupe must not advance so retry sends 2.
    scope.structuredBridgeDriverState = {
      activeDaemonTaskIds: ['t1', 't2'],
      scheduleDaemonTaskIds: ['t1', 't2'],
      oneShotScheduleTaskIds: ['t1', 't2'],
    };
    shouldFailSend = true;
    sync();
    expect(sent).toHaveLength(1);
    shouldFailSend = false;
    sync();
    expect(sent.at(-1)).toEqual({ type: 'antigravity_oneshot_timers_sync', count: 2 });

    // Pending kill excludes t1 immediately.
    scope.structuredBridgeDriverState = {
      activeDaemonTaskIds: ['t1', 't2'],
      scheduleDaemonTaskIds: ['t1', 't2'],
      oneShotScheduleTaskIds: ['t1', 't2'],
      pendingDaemonKills: [{ taskId: 't1', stepIndex: 10, isSchedule: true }],
    };
    sync();
    expect(sent.at(-1)).toEqual({ type: 'antigravity_oneshot_timers_sync', count: 1 });

    // Detaching/stopping bridge clears state and syncs back to 0.
    scope.codexBridgeWatcher = null;
    scope.codexBridgeTimer = null;
    scope.codexSubagentLimitTracker = { clear: () => {} };
    scope.codexServiceTierTracker = { detach: () => {} };
    scope.ompRetiredTranscriptPaths = new Set();
    scope.ebsdRetiredTranscriptPaths = new Set();
    scope.codexBridgeQueue = new CodexBridgeQueue();
    scope.resetThinkingChannel = () => {};
    scope.stopAllCursorCot = () => {};
    scope.stopAllAntigravityCot = () => {};
    scope.stopKimiActivityObserver = () => {};
    loadWorkerFunction<() => void>('codexBridgeDetachFile', scope)();
    expect(sent.at(-1)).toEqual({ type: 'antigravity_oneshot_timers_sync', count: 0 });

    // Re-launch then stopCodexBridge resets to 0 too.
    scope.structuredBridgeDriverState = { oneShotScheduleTaskIds: ['t3'] };
    sync();
    expect(sent.at(-1)).toEqual({ type: 'antigravity_oneshot_timers_sync', count: 1 });
    loadWorkerFunction<() => void>('stopCodexBridge', scope)();
    expect(sent.at(-1)).toEqual({ type: 'antigravity_oneshot_timers_sync', count: 0 });
  });

  it('never syncs in adopt mode or for non-antigravity CLIs', () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity', adoptMode: true },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      antigravityBridgeState: () => ({ oneShotScheduleTaskIds: ['t1'] }),
      lastSyncedAntigravityOneShotTimerCount: undefined,
      send: (msg: any) => sent.push(msg),
      log: () => {},
    };
    const sync = loadWorkerFunction<() => void>('syncAntigravityOneShotTimersToDaemon', scope);
    sync();
    expect(sent).toEqual([]);

    scope.lastInitConfig = { cliId: 'codex', adoptMode: false };
    scope.structuredBridgeIs = () => false;
    sync();
    expect(sent).toEqual([]);
  });

  it('reconcileAntigravityDaemonStateAfterAttach syncs restored live one-shot timers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ag-timer-reconcile-'));
    try {
      const rolloutPath = join(dir, 'transcript.jsonl');
      const taskId = 'aaaaaaaa-1111-2222-3333-444444444444/task-901';
      const at = (s: number) => new Date(10_000 + s * 1000).toISOString();
      writeFileSync(rolloutPath, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\nwait 5m\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 300, Prompt: 'check' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(2), content: `Tool is running as a background task with task id: ${taskId}\nTask Description: Timer: 300s, Prompt: check\n` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), content: 'scheduled' },
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      const sent: any[] = [];
      const scope: Record<string, any> = {
        lastInitConfig: { cliId: 'antigravity', adoptMode: false },
        structuredBridgeIs: (id: string) => id === 'antigravity',
        codexBridgeQueue: new CodexBridgeQueue(),
        codexBridgeOffset: statSync(rolloutPath).size,
        structuredBridgeDriverState: undefined,
        antigravityBridgeState: () => scope.structuredBridgeDriverState ?? {},
        reconcileAntigravityDaemonHistory,
        codexBridgeEventRolloutOffset,
        lastSyncedAntigravityOneShotTimerCount: undefined,
        send: (msg: any) => sent.push(msg),
        log: () => {},
      };
      scope.syncAntigravityOneShotTimersToDaemon = loadWorkerFunction<() => void>('syncAntigravityOneShotTimersToDaemon', scope);
      loadWorkerFunction<(p: string) => void>('reconcileAntigravityDaemonStateAfterAttach', scope)(rolloutPath);
      expect(sent).toEqual([{ type: 'antigravity_oneshot_timers_sync', count: 1 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SessionEventGateway admits antigravity_oneshot_timers_sync as a worker-scoped event and rejects stale workers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ag-timer-gw-'));
    const session = { appId: 'cli_timer_gw', sessionId: 'sid_timer_gw' };
    const store = new SessionContractStore(dir, session.appId);
    try {
      const dsStub = {
        larkAppId: session.appId,
        chatId: 'oc_timer_gw',
        session: { sessionId: session.sessionId, larkAppId: session.appId, status: 'active' },
        cliReadyGeneration: 0,
      } as DaemonSession;
      const controller = new SessionController(dsStub, store);
      const staleWorker = controller.bindWorker(1).worker;
      const liveWorker = controller.bindWorker(2).worker;
      const gateway = new SessionEventGateway(store, session);

      const liveCtx = {
        version: 2 as const,
        session,
        producer: liveWorker,
        eventId: `${liveWorker.workerId}:1`,
        sequence: 1,
        scope: {},
      };
      expect(gateway.admit('antigravity_oneshot_timers_sync', liveCtx, liveWorker).kind).toBe('worker');

      const staleCtx = {
        version: 2 as const,
        session,
        producer: staleWorker,
        eventId: `${staleWorker.workerId}:1`,
        sequence: 1,
        scope: {},
      };
      expect(gateway.admit('antigravity_oneshot_timers_sync', staleCtx, staleWorker)).toMatchObject({
        kind: 'reject',
        reason: 'runtime_scope_missing',
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Daemon streaming card timer-wait lifecycle (worker-pool)', () => {
  const APP = 'cli_ag_timer_card';
  const oldDataDir = config.session.dataDir;
  const originalRegistry = getActiveSessionsRegistry();
  let home: string;
  let ds: DaemonSession;
  let worker: EventEmitter & { killed: boolean; send: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; pid: number };

  beforeEach(() => {
    vi.clearAllMocks();
    __testOnly_resetLarkGate();
    vi.stubEnv('BOTMUX_LARK_QPS', '100000');
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_BASE_MS', '1');
    home = mkdtempSync(join(tmpdir(), 'ag-timer-card-'));
    const data = join(home, 'data');
    mkdirSync(data, { mode: 0o700 });
    config.session.dataDir = data;
    activeSessions.clear();
    setActiveSessionsRegistry(activeSessions);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity', replyCardMode: 'legacy' });
    ds = {
      larkAppId: APP,
      chatId: 'oc_timer',
      scope: 'chat',
      chatType: 'group',
      currentReplyTarget: { turnId: 'om_turn1', rootMessageId: 'om_root' },
      session: {
        sessionId: 'sid_timer_pool',
        larkAppId: APP,
        chatId: 'oc_timer',
        scope: 'chat',
        rootMessageId: 'om_root',
        cliId: 'antigravity',
        status: 'active',
        title: 'timer-session',
        workingDir: data,
      },
    } as unknown as DaemonSession;
    sessionStore.init(APP);
    const stored = sessionStore.createSession('oc_timer', 'om_root', 'timer-session', 'group', 'chat');
    ds.session = { ...stored, ...ds.session, sessionId: stored.sessionId };
    sessionStore.updateSession(ds.session);
    activeSessions.set(activeSessionKey(ds), ds);
    mocks.request.mockReset().mockResolvedValue({ code: 0, data: { items: [] } });
    mocks.patch.mockReset().mockResolvedValue({ code: 0 });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => data, getActiveCount: () => 1, closeSession: vi.fn() });
    worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 44444,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    ds.worker = worker as any;
    ds.workerReady = true;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.displayMode = 'hidden';
    ds.lastScreenStatus = 'working';
    ds.streamCardId = 'om_card_timer';
    ds.streamCardNonce = 'nonce_timer';
    setupWorkerHandlers(ds, worker as any);
  });

  afterEach(() => {
    __testOnly_setSuspendBackingVerifier();
    activeSessions.clear();
    setActiveSessionsRegistry(originalRegistry);
    ds.session.status = 'closed';
    sessionStore.init(APP, { owner: false });
    config.session.dataDir = oldDataDir;
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
    __testOnly_resetLarkGate();
  });

  async function emitWorkerMsg(msg: Record<string, unknown>): Promise<void> {
    await worker.listeners('message')[0](msg);
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
  }

  function lastPatchedCard() {
    const call = mocks.patch.mock.calls.at(-1);
    expect(call).toBeDefined();
    return parseCard(call![0].data.content);
  }

  it('shows timer-wait on idle, overrides mid-wait silent idle, keeps backgroundTaskCount undefined, and restores idle on count 0', async () => {
    // Timer created while turn 1 is working -> card stays working (no idle repaint yet).
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 1 });
    expect(ds.activeOneShotTimerCount).toBe(1);
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(mocks.patch).not.toHaveBeenCalled();

    // Turn 1 goes idle -> card transitions to wathet timer-wait.
    await emitWorkerMsg({ type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_turn1' });
    const waitCard = lastPatchedCard();
    expect(waitCard.title).toContain(t('card.status.scheduled_timer_wait', { count: 1 }, 'zh'));
    expect(waitCard.template).toBe(SCHEDULED_TIMER_WAIT_TEMPLATE);
    expect(waitCard.closeConfirmBusy).toBe(false);

    // Mid-wait follow-up turn starts (working -> blue), then finishes with silent idle (BOTMUX_NOTHING_TO_SEND).
    await emitWorkerMsg({ type: 'screen_update', content: 'busy', status: 'working', turnId: 'om_turn2' });
    expect(lastPatchedCard().template).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
    ds.silentIdleTurnId = 'om_turn2';
    await emitWorkerMsg({ type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_turn2' });
    const midWaitCard = lastPatchedCard();
    expect(midWaitCard.title).toContain(t('card.status.scheduled_timer_wait', { count: 1 }, 'zh'));
    expect(midWaitCard.title).not.toContain(t('card.status.idle_silent', undefined, 'zh'));
    expect(midWaitCard.template).toBe(SCHEDULED_TIMER_WAIT_TEMPLATE);

    // Timer settles while idle -> immediately repaints back to normal green idle.
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 0 });
    expect(ds.activeOneShotTimerCount).toBeUndefined();
    const settledCard = lastPatchedCard();
    expect(settledCard.title).toContain(t('card.status.idle_silent', undefined, 'zh'));
    expect(settledCard.template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('repaints immediately when timer sync arrives after idle, and never masks failed idle turns', async () => {
    await emitWorkerMsg({ type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_turn1' });
    expect(lastPatchedCard().template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    // Timer arrives after screen already went idle -> immediate PATCH.
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 2 });
    const patched = lastPatchedCard();
    expect(patched.title).toContain(t('card.status.scheduled_timer_wait', { count: 2 }, 'zh'));
    expect(patched.template).toBe(SCHEDULED_TIMER_WAIT_TEMPLATE);

    // Failed turn is never masked behind timer-wait.
    ds.failedIdleTurnId = 'om_turn_fail';
    expect(streamCardLabel(ds)).toBe('failed');
    expect(parseCard(buildStreamingCardJson(ds)).title).toContain(t('card.status.idle_failed', undefined, 'zh'));
  });

  it('clears activeOneShotTimerCount on worker retirement, clean CLI exit, and ignores stale worker syncs', async () => {
    await emitWorkerMsg({ type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_turn1' });
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 1 });
    expect(ds.activeOneShotTimerCount).toBe(1);

    // Clean CLI exit while idle clears count and repaints card back to green idle.
    await emitWorkerMsg({ type: 'claude_exit', code: 0, signal: null });
    expect(ds.activeOneShotTimerCount).toBeUndefined();
    expect(lastPatchedCard().template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    // Re-arm and retire worker -> count cleared and stale worker message rejected.
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 1 });
    expect(ds.activeOneShotTimerCount).toBe(1);
    retireWorkerProcessOnly(ds, 'test_retire');
    expect(ds.activeOneShotTimerCount).toBeUndefined();

    // Stale worker emits sync after retirement -> ignored because ds.worker !== worker.
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 3 });
    expect(ds.activeOneShotTimerCount).toBeUndefined();
  });

  async function showTimerWaitCard(): Promise<void> {
    await emitWorkerMsg({ type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_turn1' });
    await emitWorkerMsg({ type: 'antigravity_oneshot_timers_sync', count: 1 });
    expect(lastPatchedCard().title).toContain(t('card.status.scheduled_timer_wait', { count: 1 }, 'zh'));
  }

  it('repaints the card without timer header when suspend destroys the CLI and timers', async () => {
    ds.initConfig = { backendType: 'hc' } as DaemonSession['initConfig'];
    __testOnly_setSuspendBackingVerifier(() => true);
    await showTimerWaitCard();

    // The idle-TTL / live-worker-cap sweeper and /cd/rewind all enter suspendWorker.
    expect(suspendWorker(ds, 'idle_timeout')).toBe(true);
    expect(ds.activeOneShotTimerCount).toBeUndefined();
    expect(ds.lastScreenStatus).toBeUndefined();
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));

    const card = lastPatchedCard();
    expect(card.title).not.toContain('定时等待中');
    expect(card.template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('repaints the card without timer header on worker retirement', async () => {
    await showTimerWaitCard();
    retireWorkerProcessOnly(ds, 'test_retire');
    expect(ds.activeOneShotTimerCount).toBeUndefined();
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));

    const card = lastPatchedCard();
    expect(card.title).not.toContain('定时等待中');
    expect(card.template).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('repaints the card as interrupted when a ready worker exits unexpectedly', async () => {
    await emitWorkerMsg({ type: 'ready' });
    await showTimerWaitCard();

    const exitListeners = worker.listeners('exit');
    expect(exitListeners.length).toBeGreaterThan(0);
    exitListeners[0](1, null);
    expect(ds.activeOneShotTimerCount).toBeUndefined();
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));

    const card = lastPatchedCard();
    expect(card.title).not.toContain('定时等待中');
    expect(card.template).toBe(STREAM_STATUS_TEMPLATE_MAP.interrupted);
  });

  it('exit repaint wins when the clean claude_exit patch is queued behind an in-flight PATCH and generation changes', async () => {
    await emitWorkerMsg({ type: 'ready' });
    await showTimerWaitCard();

    // Occupy the card patch queue with a PATCH that stays in flight.
    let resolveInFlight: (value: unknown) => void = () => {};
    const inFlight = new Promise(resolve => { resolveInFlight = resolve; });
    mocks.patch.mockImplementationOnce(() => inFlight.then(() => ({ code: 0 })));
    worker.listeners('message')[0]({ type: 'screen_update', content: 'busy', status: 'working', turnId: 'om_turn3' });
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(true));
    const patchesBeforeExit = mocks.patch.mock.calls.length;

    // Clean CLI exit schedules its old-generation runtime patch while the
    // HTTP PATCH is still in flight (latest-wins queue, no flush yet).
    await worker.listeners('message')[0]({ type: 'claude_exit', code: 0, signal: null });
    expect(ds.cardPatchInFlight).toBe(true);

    // Worker process exits and bumps the generation before that queued patch
    // flushes; the exit cleanup must enqueue its own new-generation paint.
    worker.listeners('exit')[0](1, null);
    expect(ds.activeOneShotTimerCount).toBeUndefined();

    resolveInFlight({ code: 0 });
    await vi.waitFor(() => expect(mocks.patch.mock.calls.length).toBeGreaterThan(patchesBeforeExit));
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));

    const card = lastPatchedCard();
    expect(card.title).not.toContain('定时等待中');
    expect(card.template).toBe(STREAM_STATUS_TEMPLATE_MAP.interrupted);
  });
});
