/** Prompt-cache keep-alive attribution across a REAL persistent-CLI reattach.
 * Worker payload enrichment and the daemon's screen/screenshot IPC handlers are
 * exercised separately so a green state-machine test cannot hide unwired IPC. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

vi.mock('../src/im/lark/cot-message.js', () => ({
  handleCotThinkingUpdate: vi.fn(), handleCotThinkingSuperseded: vi.fn(), finalizeCotMessage: vi.fn(),
  cotMessageFinishStatus: vi.fn(() => undefined), abortCotMessage: vi.fn(), resumeCotMessage: vi.fn(),
  cotMessageCarriesTurn: vi.fn(() => false), hasCotMessageForTurn: vi.fn(() => false),
  prepareCotMessageBeforeReply: vi.fn(),
}));
vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}), deleteMessage: vi.fn(async () => {}),
  MessageWithdrawnError: class extends Error {},
}));
vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'), buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{}'), buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
}));
vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' }, session: { dataDir: '/tmp/prompt-cache-reattach-unused' },
    daemon: { backendType: 'tmux', cliId: 'claude-code' },
  },
}));
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(), cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(), closeSession: vi.fn(), updateSession: vi.fn(), updateSessionPid: vi.fn(),
}));
vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()), saveFrozenCards: vi.fn(),
}));
vi.mock('../src/core/session-manager.js', () => ({
  ensureSessionWhiteboard: vi.fn(), persistStreamCardState: vi.fn(),
}));
vi.mock('../src/core/dashboard-events.js', () => ({ dashboardEventBus: { publish: vi.fn() } }));
vi.mock('../src/core/dashboard-rows.js', () => ({ composeRowFromActive: vi.fn(() => ({ tokenUsage: null })) }));
vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/backend/tmux-backend.js', () => ({ TmuxBackend: class {} }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {}, WSClient: class { start() {} }, EventDispatcher: class { register() {} }, LoggerLevel: { info: 2 },
}));

import {
  __testOnly_setupWorkerHandlers,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { notePromptCacheKeepaliveTurnStarted } from '../src/core/prompt-cache-keepalive.js';

const NOON = new Date(2026, 9, 23, 12, 0, 0).getTime();
const IDLE_SINCE = NOON - 55 * 60_000;

function ipcPayload(msg: WorkerToDaemon, persistentReattach: boolean): WorkerToDaemon {
  return loadWorkerFunction<(input: WorkerToDaemon) => WorkerToDaemon>('workerIpcPayload', {
    lastSpawnPersistentReattach: persistentReattach,
  })(msg);
}

describe('worker persistent-reattach IPC evidence', () => {
  it.each([
    [{ type: 'ready', port: 0, token: 'tok' } as const],
    [{ type: 'screen_update', content: 'working', status: 'working' } as const],
    [{ type: 'screenshot_uploaded', imageKey: 'img_working', status: 'working' } as const],
  ])('marks $type only after an actual persistent reattach', (msg) => {
    expect(ipcPayload(msg, true)).toEqual({ ...msg, persistentReattach: true });
    expect(ipcPayload(msg, false)).toEqual(msg);
    expect(ipcPayload(msg, false)).not.toHaveProperty('persistentReattach');
  });
});

function setupDaemon(options: { screenshot?: boolean } = {}) {
  const worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 4242,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = {
    session: {
      sessionId: 'sid-keepalive-reattach', rootMessageId: 'om_root', chatId: 'oc_chat',
      status: 'active', createdAt: new Date(NOON).toISOString(), chatType: 'p2p',
      cliId: 'claude-code', backendType: 'tmux', workingDir: '/repo', workerGeneration: 2,
    },
    worker, workerGeneration: 2, workerReady: true, workerPort: 9999, workerToken: 'tok',
    larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'p2p', scope: 'chat',
    spawnedAt: NOON, lastMessageAt: NOON, hasHistory: true, workingDir: '/repo',
    initConfig: { cliId: 'claude-code', backendType: 'tmux', locale: 'zh' },
    displayMode: options.screenshot ? 'screenshot' : 'hidden',
    streamCardPending: false, streamCardId: options.screenshot ? 'om_live_card' : undefined,
    streamCardNonce: options.screenshot ? 'nonce_live' : undefined,
    lastScreenStatus: 'idle', idleSinceAt: IDLE_SINCE,
    promptCacheKeepalive: {
      pings: 1, lastPingAt: NOON, inFlightSince: NOON, idleSinceAt: IDLE_SINCE,
      inFlightWorkerGeneration: 1,
    },
  } as unknown as DaemonSession;
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  __testOnly_setupWorkerHandlers(ds, worker as any, { ready: true, failureNotified: false }, 2);
  return { ds, worker };
}

describe('daemon persistent-reattach screen handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOON + 2_000);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
  });

  afterEach(() => {
    setActiveSessionsRegistry(undefined);
    vi.useRealTimers();
  });

  it('rebinds before screen_update projection and restores the original idle stretch on idle', () => {
    const { ds, worker } = setupDaemon();
    worker.emit('message', {
      type: 'screen_update', content: 'keep-alive running', status: 'working', persistentReattach: true,
    });
    expect(ds.busySinceAt).toBeUndefined();
    expect(ds.promptCacheKeepalive?.inFlightWorkerGeneration).toBe(2);

    vi.setSystemTime(NOON + 20_000);
    worker.emit('message', {
      type: 'screen_update', content: 'keep-alive done', status: 'idle', persistentReattach: true,
    });
    expect(ds.idleSinceAt).toBe(IDLE_SINCE);
    expect(ds.promptCacheKeepalive?.inFlightSince).toBeUndefined();
  });

  it('keeps the cold-spawn generation fence when screen evidence is absent', () => {
    const { ds, worker } = setupDaemon();
    worker.emit('message', { type: 'screen_update', content: 'real new work', status: 'working' });
    expect(ds.busySinceAt).toBe(NOON + 2_000);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('gives explicit direct-terminal work precedence over warm reattach attribution', () => {
    const { ds, worker } = setupDaemon();
    worker.emit('message', {
      type: 'screen_update', content: 'keep-alive running', status: 'working', persistentReattach: true,
    });
    expect(ds.promptCacheKeepalive?.inFlightWorkerGeneration).toBe(2);
    expect(ds.busySinceAt).toBeUndefined();

    vi.setSystemTime(NOON + 5_000);
    worker.emit('message', {
      type: 'screen_update', content: 'human work', status: 'working',
      directSubmit: true, persistentReattach: true,
    });
    expect(ds.busySinceAt).toBe(NOON + 5_000);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('rebinds on ready before an unattended maintenance turn can start', () => {
    const { ds, worker } = setupDaemon();
    worker.emit('message', { type: 'ready', port: 0, token: 'tok', persistentReattach: true });
    notePromptCacheKeepaliveTurnStarted(ds, { unattended: true }, NOON + 3_000);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('also rebinds before screenshot_uploaded projection', () => {
    const { ds, worker } = setupDaemon({ screenshot: true });
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_keepalive', status: 'working', persistentReattach: true,
    });
    expect(ds.currentImageKey).toBe('img_keepalive');
    expect(ds.busySinceAt).toBeUndefined();
    expect(ds.promptCacheKeepalive?.inFlightWorkerGeneration).toBe(2);
  });
});

describe('session worker-ready hook', () => {
  afterEach(() => {
    setActiveSessionsRegistry(undefined);
    vi.useRealTimers();
  });

  it('runs on every ready of the session, so the idleAutoCompact default applies from the first card', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOON);
    const onSessionWorkerReady = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1, closeSession: vi.fn(), onSessionWorkerReady,
    } as any);
    const { ds, worker } = setupDaemon();
    worker.emit('message', { type: 'ready', port: 0, token: 'tok' });
    expect(onSessionWorkerReady).toHaveBeenCalledTimes(1);
    expect(onSessionWorkerReady).toHaveBeenCalledWith(ds);
  });
});
