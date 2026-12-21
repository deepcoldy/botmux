/**
 * Regression suite for two concurrent state-machine bugs that stranded Lark
 * streaming status cards at 「工作中」:
 *
 *  1. Silent scheduled host (`isSilentScheduledTurn`) absorbs a visible user
 *     turn (`cct_*` / `om_*`): on turn end the worker emits `turn_terminal` for
 *     both turns and `screen_update(idle, turnId=silentHost)`. The daemon used
 *     to cancel the 2s post-terminal settle timer BEFORE checking
 *     `managedAuxUiSuppressed`, then broke out without PATCHing the existing
 *     visible card — stranding it forever. Residual host busy frames could also
 *     trip `isLiveWorkFrameAfterTerminal` because `hostTurnId !== visibleTurnId`.
 *  2. Head-of-line dropped turns (and analogous bridge drops: expired unstarted
 *     marks, rate-limited skips, failed non-durable marks, expired structured
 *     heads) cleared their local bridge journal without settling daemon
 *     `ds.acceptedInputTurns`, poisoning `hasUnsettledAcceptedInput(ds)` for
 *     the rest of the worker generation and permanently disabling both the 2s
 *     fallback and the 60s `sweepStaleLiveCardStatuses` self-heal.
 *
 * Dual-engine compatible (Vitest + Bun).
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  class MessageUpdateExpiredError extends Error {
    constructor(id: string) { super(`expired: ${id}`); this.name = 'MessageUpdateExpiredError'; }
  }
  return {
    updateMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => true),
    getMessageDetail: vi.fn(async () => ({})),
    addReaction: vi.fn(async () => 'reaction_id'),
    removeReaction: vi.fn(async () => {}),
    sendUserMessage: vi.fn(async () => {}),
    sendEphemeralCard: vi.fn(async () => 'om_eph'),
    getChatInfo: vi.fn(),
    MessageWithdrawnError,
    MessageUpdateExpiredError,
  };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn((...args: any[]) => JSON.stringify({ type: 'streaming', status: args[5] })),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn((larkAppId: string) => ({
    config: {
      larkAppId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...(larkAppId === 'app_api_only' ? { apiOnly: true } : {}),
      ...(larkAppId === 'app_no_card' ? { disableStreamingCard: true } : {}),
    },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => 'feishu'),
  normalizeUsageDisplay: vi.fn(() => 'off'),
  resolveUsageDisplay: vi.fn(() => 'off'),
  resolveBrandLabel: vi.fn(() => 'Feishu'),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/silent-turn-hol-settle-inert' },
    daemon: { backendType: 'pty', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  updateSessionPid: vi.fn(),
  getOwnedSession: vi.fn(),
  getSession: vi.fn(),
  listSessions: vi.fn(() => []),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', () => ({
  persistStreamCardState: vi.fn(),
  ensureSessionWhiteboard: vi.fn(),
  rememberLastCliInput: vi.fn(),
  getSessionWorkingDir: vi.fn(() => '/tmp'),
}));

vi.mock('../src/services/usage-ledger.js', () => ({
  anchorUsageForDaemonSession: vi.fn(),
  recordOwnershipForDaemonSession: vi.fn(),
  recordUsageForDaemonSession: vi.fn(),
  reconcileUsageForDaemonSession: vi.fn(),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: undefined })),
}));

vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ createCliAdapterSync: vi.fn() }));
vi.mock('../src/services/local-cli-opener.js', () => ({
  isLocalCliOpenEnabled: vi.fn(() => false),
  isLocalCliOpenReady: vi.fn(() => false),
}));
vi.mock('../src/adapters/cli/claude-code.js', () => ({ claudeJsonlPathForSession: vi.fn() }));
vi.mock('../src/adapters/backend/tmux-backend.js', () => ({ TmuxBackend: class {} }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import { config } from '../src/config.js';
import { deleteMessage, updateMessage } from '../src/im/lark/client.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  cachedStreamingCardStatus,
  hasUnsettledAcceptedInput,
  initWorkerPool,
  isForkSourceBusy,
  killWorker,
  postTurnStartingCard,
  readWorkerObserveTerminalTail,
  setActiveSessionsRegistry,
  suspendWorker,
  sweepStaleLiveCardStatuses,
  __testOnly_setSuspendBackingVerifier,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { armSilentScheduledTurn, isSilentScheduledTurn, noteNonSilentTurnActivity } from '../src/core/silent-schedule-turns.js';
import { SessionEventGateway } from '../src/core/session-event-gateway.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import { armPreStartDiagnostic } from '../src/services/pre-start-diagnostic.js';
import { BridgeTurnQueue, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import { CodexBridgeQueue, pruneExpiredPreStartHeadsAndEmit } from '../src/services/codex-bridge-queue.js';
import { uncollectedTurnsNeedingNotice } from '../src/services/structured-uncollected-notice.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';

const APP = 'app_test';
const SESSION = 'sid-silent-hol-0001';
const SILENT_HOST = 'schedule:313abc:run-1';
const VISIBLE_TURN = 'cct_ece395d7';
const CARD = 'om_card_visible_1';

let dataDir: string;
let previousDataDir: string;
let sessionReplyMock: ReturnType<typeof vi.fn>;
let durableExpiryReadyMock: ReturnType<typeof vi.fn>;
let durableExpiryAcknowledged = false;

function makeFakeWorker() {
  const w = new EventEmitter() as any;
  w.killed = false;
  w.send = vi.fn(() => true);
  w.kill = vi.fn();
  w.pid = 42424;
  w.stdout = new EventEmitter();
  w.stderr = new EventEmitter();
  return w;
}

function makeDs(overrides?: Partial<DaemonSession>): DaemonSession {
  const larkAppId = overrides?.larkAppId ?? APP;
  const chatId = overrides?.chatId ?? 'oc_chat';
  return {
    session: {
      sessionId: SESSION,
      rootMessageId: 'om_root',
      chatId,
      title: 'Test Session',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
      cliId: 'claude-code',
      workerGeneration: 1,
    },
    worker: makeFakeWorker(),
    workerPort: 9999,
    workerToken: 'tok',
    workerGeneration: 1,
    workerReady: true,
    larkAppId,
    chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    displayMode: 'hidden',
    streamCardNonce: 'n1',
    currentTurnTitle: 'Test task',
    ...overrides,
  } as DaemonSession;
}

function setupDs(overrides?: Partial<DaemonSession>): DaemonSession {
  const ds = makeDs(overrides);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  __testOnly_setupWorkerHandlers(ds, ds.worker as any);
  return ds;
}

function patchedStatuses(): unknown[] {
  return vi.mocked(updateMessage).mock.calls.map(call => {
    try { return JSON.parse(String(call[2])).status; } catch { return undefined; }
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = mkdtempSync(join(tmpdir(), 'silent-turn-hol-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  vi.mocked(updateMessage).mockReset();
  vi.mocked(updateMessage).mockResolvedValue(undefined as any);
  sessionReplyMock = vi.fn(async () => CARD);
  durableExpiryAcknowledged = false;
  durableExpiryReadyMock = vi.fn(() => durableExpiryAcknowledged);
  initWorkerPool({
    sessionReply: sessionReplyMock as any,
    onDurableExpiryReady: durableExpiryReadyMock as any,
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
});

afterEach(() => {
  vi.useRealTimers();
  __testOnly_setSuspendBackingVerifier();
  setActiveSessionsRegistry(new Map());
  config.session.dataDir = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('idle trailing-frame card-post fence', () => {
  function installCapSuspension() {
    let current: DaemonSession | undefined;
    const enforceLiveSessionCap = vi.fn(() => {
      if (current) suspendWorker(current, 'live_worker_cap');
    });
    initWorkerPool({
      sessionReply: sessionReplyMock as any,
      onDurableExpiryReady: durableExpiryReadyMock as any,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      enforceLiveSessionCap,
    } as any);
    __testOnly_setSuspendBackingVerifier(() => true);
    return {
      enforceLiveSessionCap,
      bind(ds: DaemonSession) { current = ds; },
    };
  }

  it.each([false, true])(
    'silent schedule retirement + unattributed idle + cap suspend never posts or recalls (pending=%s)',
    async streamCardPending => {
      const cap = installCapSuspension();
      const ds = setupDs({
        streamCardId: undefined,
        streamCardPending,
        streamCardPendingTurnId: streamCardPending ? SILENT_HOST : undefined,
        currentTurnId: 'om_previous_human',
        lastTurnTerminalTurnId: 'om_previous_human',
        lastTurnTerminalStatus: 'completed',
        lastScreenStatus: 'working',
        initConfig: { backendType: 'tmux' } as any,
      });
      cap.bind(ds);
      vi.mocked(deleteMessage).mockClear();
      noteNonSilentTurnActivity(ds);
      armSilentScheduledTurn(ds, SILENT_HOST);

      (ds.worker as any).emit('message', {
        type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
      });
      // retireStructuredTurnAttribution has cleared currentBotmuxTurnId.
      (ds.worker as any).emit('message', {
        type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: undefined,
      });
      await flushMicrotasks();

      expect(cap.enforceLiveSessionCap).toHaveBeenCalledTimes(1);
      expect(ds.worker).toBeNull();
      expect({
        posts: sessionReplyMock.mock.calls.length,
        recalls: vi.mocked(deleteMessage).mock.calls.length,
      }).toEqual({ posts: 0, recalls: 0 });
    },
  );

  it('rebuilds the idle card after an expired/withdrawn final PATCH cleared streamCardId', async () => {
    // A final idle PATCH that hits MessageUpdateExpiredError/MessageWithdrawnError
    // clears ds.streamCardId (worker-pool update error handling) so the next
    // frame can republish. The terminal attribution is unchanged; a same-turn
    // post-terminal idle fence must not swallow that recovery.
    const ds = setupDs({
      streamCardId: undefined,
      streamCardPending: false,
      currentTurnId: VISIBLE_TURN,
      lastTurnTerminalTurnId: VISIBLE_TURN,
      lastTurnTerminalStatus: 'completed',
      lastScreenStatus: 'idle',
      initConfig: { backendType: 'tmux' } as any,
    });
    sessionReplyMock.mockClear();

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    killWorker(ds);
  });

  it('keeps an executed earlier silent turn quiet when a newer silent turn is only queued', async () => {
    // A executed (screen + terminal evidence); B is armed/queued behind A but
    // has no execution/terminal evidence. A's unattributed idle tail must stay
    // silent even though latestSilentScheduledTurn points at B.
    const cap = installCapSuspension();
    const queued = 'schedule:313abc:run-2';
    const ds = setupDs({
      streamCardId: undefined,
      streamCardPending: false,
      currentTurnId: SILENT_HOST,
      lastScreenStatus: 'working',
    });
    cap.bind(ds);
    noteNonSilentTurnActivity(ds);
    armSilentScheduledTurn(ds, SILENT_HOST);
    ds.lastScreenTurnId = SILENT_HOST;
    ds.lastScreenTurnGeneration = 1;
    ds.lastTurnTerminalTurnId = SILENT_HOST;
    ds.lastTurnTerminalStatus = 'completed';
    ds.terminalIdentityTurnIds = new Set([SILENT_HOST]);
    ds.lastScreenTurnId = undefined;
    ds.lastScreenTurnGeneration = undefined;
    armSilentScheduledTurn(ds, queued);
    sessionReplyMock.mockClear();
    vi.mocked(deleteMessage).mockClear();

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'A trailing prompt ready', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();

    expect({
      posts: sessionReplyMock.mock.calls.length,
      recalls: vi.mocked(deleteMessage).mock.calls.length,
    }).toEqual({ posts: 0, recalls: 0 });
    killWorker(ds);
  });

  it.each([
    ['a newer current turn', { currentTurnId: 'om_new_human', frameTurnId: undefined }],
    ['an explicit other frame turn', { currentTurnId: VISIBLE_TURN, frameTurnId: 'om_other_turn' }],
  ])('still creates the idle card when the terminal belongs to %s', async (_label, { currentTurnId, frameTurnId }) => {
    const ds = setupDs({
      streamCardId: undefined,
      streamCardPending: false,
      currentTurnId,
      lastTurnTerminalTurnId: VISIBLE_TURN,
      lastTurnTerminalStatus: 'completed',
      lastScreenStatus: 'working',
      initConfig: { backendType: 'tmux' } as any,
    });
    sessionReplyMock.mockClear();

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'fresh prompt ready', status: 'idle', turnId: frameTurnId,
    });
    await flushMicrotasks();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    killWorker(ds);
  });

  it('directSubmit working immediately restores visible card delivery after a silent schedule', async () => {
    const ds = setupDs({
      streamCardId: undefined,
      streamCardPending: false,
      currentTurnId: 'om_previous_human',
      lastTurnTerminalTurnId: 'om_previous_human',
      lastTurnTerminalStatus: 'completed',
      lastScreenStatus: 'working',
      suppressRecoveryCard: true,
    });
    noteNonSilentTurnActivity(ds);
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent prompt ready', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();

    sessionReplyMock.mockClear();
    ds.streamCardId = undefined;
    ds.streamCardPending = false;
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'human web input running', status: 'working', directSubmit: true, turnId: undefined,
    });
    await flushMicrotasks();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.suppressRecoveryCard).toBeUndefined();
    expect(isSilentScheduledTurn(ds, undefined)).toBe(false);
    killWorker(ds);
  });

  it.each(['direct_submit_started', 'terminal_input'] as const)('%s clears recovery silence before the first human screen frame', async eventType => {
    const ds = setupDs({
      streamCardId: undefined,
      currentTurnId: 'om_previous_human',
      lastTurnTerminalTurnId: 'om_previous_human',
      lastTurnTerminalStatus: 'completed',
      lastScreenStatus: 'working',
      suppressRecoveryCard: true,
    });
    noteNonSilentTurnActivity(ds);
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });

    (ds.worker as any).emit('message', eventType === 'direct_submit_started'
      ? { type: eventType, directSubmitId: 'web-submit-recovery-1', at: Date.now() }
      : { type: eventType, submitted: true, directSubmitId: 'web-submit-recovery-1', at: Date.now() });
    await flushMicrotasks();

    expect(ds.suppressRecoveryCard).toBeUndefined();
    expect(sessionReplyMock).not.toHaveBeenCalled();
    killWorker(ds);
  });

  it('a queued but unexecuted silent run cannot claim the preceding human turn\'s trailing idle', async () => {
    const ds = setupDs({
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
      streamCardPending: true,
      streamCardPendingTurnId: VISIBLE_TURN,
      streamCardTurnGeneration: 2,
    });
    noteNonSilentTurnActivity(ds);
    await postTurnStartingCard(ds, sessionReplyMock as any, VISIBLE_TURN);
    await flushMicrotasks();
    expect(ds.streamCardId).toBe(CARD);
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'human running', status: 'working', turnId: VISIBLE_TURN,
    });

    // The schedule is admitted behind the human turn but has emitted neither a
    // silent screen frame nor a silent terminal of its own.
    armSilentScheduledTurn(ds, SILENT_HOST);
    vi.mocked(updateMessage).mockClear();
    sessionReplyMock.mockClear();
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'human prompt ready', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();

    expect(patchedStatuses()).toEqual(['idle']);
    expect(sessionReplyMock).not.toHaveBeenCalled();
    killWorker(ds);
  });

  it('a newly admitted human turn restores visible card delivery after a silent schedule', async () => {
    const ds = setupDs({
      streamCardId: undefined,
      streamCardPending: false,
      currentTurnId: 'om_previous_human',
      lastTurnTerminalTurnId: 'om_previous_human',
      lastTurnTerminalStatus: 'completed',
      lastScreenStatus: 'working',
    });
    noteNonSilentTurnActivity(ds);
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent prompt ready', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();

    sessionReplyMock.mockClear();
    ds.streamCardId = undefined;
    noteNonSilentTurnActivity(ds);
    ds.currentTurnId = VISIBLE_TURN;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = VISIBLE_TURN;
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'human reply running', status: 'working', turnId: VISIBLE_TURN,
    });
    await flushMicrotasks();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    killWorker(ds);
  });
});

describe('Scenario A: silent scheduled host absorbing visible turn settles card to idle', () => {
  it('immediately PATCHes the visible working card to idle on silent host idle edge without creating a new card', async () => {
    const ds = setupDs({ lastScreenStatus: 'idle' });
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', {
      type: 'turn_input_committed', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent running', status: 'working', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();
    // Silent scheduled turn alone must NEVER post a streaming card.
    expect(sessionReplyMock).not.toHaveBeenCalled();

    // Visible user card-click turn enters while silent host is running.
    noteNonSilentTurnActivity(ds);
    ds.currentTurnId = VISIBLE_TURN;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = VISIBLE_TURN;
    ds.streamCardTurnGeneration = 2;
    await postTurnStartingCard(ds, sessionReplyMock as any, VISIBLE_TURN);
    await flushMicrotasks();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.streamCardId).toBe(CARD);
    expect(cachedStreamingCardStatus(ds)).toBe('working');

    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: VISIBLE_TURN });
    (ds.worker as any).emit('message', {
      type: 'native_input_consumed',
      turnId: VISIBLE_TURN,
      proofKind: 'claude_transcript_user_record',
      absorbedIntoTurnId: SILENT_HOST,
      absorbedIntoDispatchAttempt: 1,
    });
    vi.mocked(updateMessage).mockClear();
    sessionReplyMock.mockClear();

    // Whole merged round finishes: host terminal, absorbed visible terminal, then
    // markPromptReady emits screen_update(idle, turnId=SILENT_HOST).
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, dispatchAttempt: 1, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
      absorbedIntoTurnId: SILENT_HOST, absorbedIntoDispatchAttempt: 1,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();

    // Visible card immediately PATCHes to idle; silent host creates no card.
    expect(patchedStatuses()).toEqual(['idle']);
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    expect(sessionReplyMock).not.toHaveBeenCalled();

    // 2s fallback was superseded by the real PATCH — no duplicate idle PATCH.
    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(patchedStatuses()).toEqual([]);
    killWorker(ds);
  });

  async function verifySilentHostIdleDirectSubmit(order: 'before-write' | 'after-write'): Promise<void> {
    const ds = setupDs({ lastScreenStatus: 'idle' });
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', {
      type: 'turn_input_committed', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent running', status: 'working', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();

    noteNonSilentTurnActivity(ds);
    ds.currentTurnId = VISIBLE_TURN;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = VISIBLE_TURN;
    ds.streamCardTurnGeneration = 2;
    await postTurnStartingCard(ds, sessionReplyMock as any, VISIBLE_TURN);
    await flushMicrotasks();
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: VISIBLE_TURN });
    (ds.worker as any).emit('message', {
      type: 'native_input_consumed', turnId: VISIBLE_TURN,
      proofKind: 'claude_transcript_user_record',
      absorbedIntoTurnId: SILENT_HOST, absorbedIntoDispatchAttempt: 1,
    });

    let realCardStatus = 'working';
    const delivered: string[] = [];
    let idleWrites = 0;
    let releaseIdle: (() => void) | undefined;
    vi.mocked(updateMessage).mockClear();
    vi.mocked(updateMessage).mockImplementation(async (_app, _id, json, opts) => {
      const status = JSON.parse(String(json)).status as string;
      const complete = (): void => {
        realCardStatus = status;
        delivered.push(status);
      };
      if (status === 'idle' && idleWrites++ === 0) {
        if (order === 'after-write') opts?.beforeWrite?.();
        return new Promise<void>((resolve, reject) => {
          releaseIdle = () => {
            try {
              if (order === 'before-write') opts?.beforeWrite?.();
              complete();
              resolve();
            } catch (error) { reject(error); }
          };
        });
      }
      opts?.beforeWrite?.();
      complete();
    });

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, dispatchAttempt: 1, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
      absorbedIntoTurnId: SILENT_HOST, absorbedIntoDispatchAttempt: 1,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();
    expect(releaseIdle).toBeDefined();

    (ds.worker as any).emit('message', { type: 'direct_submit_started' });
    await flushMicrotasks();
    releaseIdle!();
    await flushMicrotasks();

    if (order === 'before-write') expect(delivered).not.toContain('idle');
    else expect(delivered).toEqual(['idle', 'working']);
    expect(realCardStatus).toBe('working');
    await vi.advanceTimersByTimeAsync(2_500);
    await flushMicrotasks();
    expect(realCardStatus).toBe('working');
    killWorker(ds);
  }

  it('rejects the silent-host idle write when direct submit starts before beforeWrite', async () => {
    await verifySilentHostIdleDirectSubmit('before-write');
  });

  it('repaints working when direct submit starts after the silent-host idle beforeWrite', async () => {
    await verifySilentHostIdleDirectSubmit('after-write');
  });

  it('does not create a card or spuriously PATCH an already-idle card (tracked OR restored/untracked) when a silent turn finishes alone', async () => {
    for (const initialStatus of ['idle', undefined] as const) {
      vi.mocked(updateMessage).mockClear();
      sessionReplyMock.mockClear();
      // Restored / untracked card: visibleStreamingCardStatus is empty.
      const ds = setupDs({
        streamCardId: CARD,
        currentTurnId: 'om_prev_visible',
        lastScreenStatus: initialStatus,
        lastTurnTerminalTurnId: 'om_prev_visible',
        lastTurnTerminalStatus: 'completed',
      });

      armSilentScheduledTurn(ds, SILENT_HOST);
      (ds.worker as any).emit('message', {
        type: 'screen_update', content: 'silent working', status: 'working', turnId: SILENT_HOST,
      });
      (ds.worker as any).emit('message', {
        type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
      });
      (ds.worker as any).emit('message', {
        type: 'screen_update', content: 'silent idle', status: 'idle', turnId: SILENT_HOST,
      });
      await flushMicrotasks();

      expect(sessionReplyMock, `initialStatus=${String(initialStatus)}`).not.toHaveBeenCalled();
      expect(patchedStatuses(), `initialStatus=${String(initialStatus)}`).toEqual([]);
      killWorker(ds);
    }
  });

  it('does not prematurely flip an absorbed but still-unsettled visible turn card on a mid-turn silent host idle frame', async () => {
    // Fresh session (lastTurnTerminalStatus === undefined): visible turn is
    // absorbed into SILENT_HOST via native_input_consumed, but neither turn has
    // emitted turn_terminal yet (hasUnsettledAcceptedInput === true).
    const ds = setupDs({ lastScreenStatus: 'idle' });
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', { type: 'capture_identity', revision: 1, turnId: SILENT_HOST });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: SILENT_HOST, dispatchAttempt: 1 });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent working', status: 'working', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    noteNonSilentTurnActivity(ds);
    ds.currentTurnId = VISIBLE_TURN;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = VISIBLE_TURN;
    ds.streamCardTurnGeneration = 2;
    await postTurnStartingCard(ds, sessionReplyMock as any, VISIBLE_TURN);
    await flushMicrotasks();
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: VISIBLE_TURN });
    (ds.worker as any).emit('message', {
      type: 'native_input_consumed',
      turnId: VISIBLE_TURN,
      proofKind: 'claude_transcript_user_record',
      absorbedIntoTurnId: SILENT_HOST,
      absorbedIntoDispatchAttempt: 1,
    });
    vi.mocked(updateMessage).mockClear();

    // Transient mid-turn idle frame from SILENT_HOST while turn is still active.
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'transient idle', status: 'idle', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual([]);
    killWorker(ds);
  });

  it('keeps 2s and 120s self-heal retryable when silent-host idle PATCH hits a transient 503 on an untracked busy card', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, SILENT_HOST);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
      absorbedIntoTurnId: SILENT_HOST,
    });

    // First idle PATCH from silent host fails with 503; 2s settle also fails once.
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('503 host idle'));
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('503 2s fallback'));
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: SILENT_HOST,
    });
    await flushMicrotasks();
    expect(vi.mocked(updateMessage)).toHaveBeenCalledTimes(1);

    // 2s fallback was NOT cancelled on failed delivery and retries!
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(vi.mocked(updateMessage)).toHaveBeenCalledTimes(2);

    // 120s runtime sweep also sees the card is still tracked as busy and heals it.
    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('does not poison an untracked idle card as busy during a substitute turn working->idle cycle', async () => {
    const ds = makeDs({
      scope: 'chat',
      streamCardId: CARD,
      currentTurnId: 'om_prev_visible',
      lastScreenStatus: 'idle',
      lastTurnTerminalTurnId: 'om_prev_visible',
      lastTurnTerminalStatus: 'completed',
      lastTurnTerminalAt: Date.now() - 10_000,
    });
    const subTurn = 'om_sub_idle_check';
    ds.session.replyTargets = {
      om_prev_visible: { turnId: 'om_prev_visible', substitute: false } as any,
      [subTurn]: { turnId: subTurn, substitute: true } as any,
    };
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'sub working', status: 'working', turnId: subTurn,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'sub idle', status: 'idle', turnId: subTurn,
    });
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual([]);

    await vi.advanceTimersByTimeAsync(125_000);
    expect(sweepStaleLiveCardStatuses(APP)).toBe(0);
    killWorker(ds);
  });

  it('still records postTerminalLiveWorkAt and keeps isForkSourceBusy true on disableStreamingCard bots during directSubmit', async () => {
    const ds = setupDs({
      larkAppId: 'app_no_card',
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'direct web work', status: 'working', directSubmit: true,
    });
    await flushMicrotasks();

    expect(ds.postTerminalLiveWorkAt).toBeDefined();
    expect(isForkSourceBusy(ds)).toBe(true);
    killWorker(ds);
  });

  it('does not prematurely flip a queued (unabsorbed, unterminated) visible turn card to idle when silent host finishes', async () => {
    const ds = setupDs({ lastScreenStatus: 'idle' });
    armSilentScheduledTurn(ds, SILENT_HOST);
    (ds.worker as any).emit('message', { type: 'capture_identity', revision: 1, turnId: SILENT_HOST });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'silent running', status: 'working', turnId: SILENT_HOST,
    });
    await flushMicrotasks();

    noteNonSilentTurnActivity(ds);
    ds.currentTurnId = 'om_queued_visible';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_queued_visible';
    ds.streamCardTurnGeneration = 2;
    await postTurnStartingCard(ds, sessionReplyMock as any, 'om_queued_visible');
    await flushMicrotasks();
    vi.mocked(updateMessage).mockClear();

    // Only silent host finishes; queued visible turn has neither been absorbed nor terminated.
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'between turns', status: 'idle', turnId: SILENT_HOST,
    });
    await flushMicrotasks();

    expect(patchedStatuses()).toEqual([]);
    expect(cachedStreamingCardStatus(ds)).toBe('working');
    killWorker(ds);
  });

  it('preserves security boundaries: apiOnly, virtual chat, silent listener, meeting-driven, and ordinaryManagedSuppression never PATCH', async () => {
    const cases: Array<{ name: string; build: () => DaemonSession; frameAttempt?: number; visibleAttempt?: number }> = [
      {
        name: 'apiOnly bot',
        build: () => setupDs({ larkAppId: 'app_api_only', streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' }),
      },
      {
        name: 'no-transport virtual chat',
        build: () => setupDs({ chatId: 'http_async_1', streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' }),
      },
      {
        name: 'silent message listener session',
        build: () => {
          const ds = makeDs({ streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' });
          ds.session.messageListenerRun = { taskId: 'ml-1', replyMode: 'none' } as any;
          setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
          __testOnly_setupWorkerHandlers(ds, ds.worker as any);
          return ds;
        },
      },
      {
        name: 'meeting-driven turn on vcMeetingReceiver',
        frameAttempt: 1,
        build: () => {
          const ds = makeDs({ streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' });
          (ds.session as any).vcMeetingReceiver = { meetingId: 'm-1' };
          setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
          __testOnly_setupWorkerHandlers(ds, ds.worker as any);
          return ds;
        },
      },
      {
        name: 'ordinaryManagedSuppression on silent host attempt',
        frameAttempt: 1,
        build: () => {
          const ds = setupDs({ streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' });
          ds.suppressedFinalOutputTurns = new Map([[SILENT_HOST, 1]]);
          return ds;
        },
      },
      {
        name: 'ordinaryManagedSuppression on visibleTurnId attempt with attempt-less silent host frame',
        visibleAttempt: 1,
        build: () => {
          const ds = setupDs({ streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' });
          ds.suppressedFinalOutputTurns = new Map([[VISIBLE_TURN, 1]]);
          return ds;
        },
      },
      {
        name: 'durable meeting-driven visibleTurnId with attempt-less silent host frame',
        visibleAttempt: 1,
        build: () => {
          const ds = makeDs({ streamCardId: CARD, currentTurnId: VISIBLE_TURN, lastScreenStatus: 'working' });
          (ds.session as any).vcMeetingReceiver = { meetingId: 'm-2' };
          setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
          __testOnly_setupWorkerHandlers(ds, ds.worker as any);
          return ds;
        },
      },
    ];

    for (const c of cases) {
      vi.mocked(updateMessage).mockClear();
      const ds = c.build();
      armSilentScheduledTurn(ds, SILENT_HOST);
      (ds.worker as any).emit('message', {
        type: 'turn_terminal',
        sessionId: SESSION,
        turnId: VISIBLE_TURN,
        status: 'completed',
        ...(c.visibleAttempt !== undefined ? { dispatchAttempt: c.visibleAttempt } : {}),
      });
      (ds.worker as any).emit('message', {
        type: 'screen_update',
        content: 'idle',
        status: 'idle',
        turnId: SILENT_HOST,
        ...(c.frameAttempt !== undefined ? { dispatchAttempt: c.frameAttempt } : {}),
      });
      await flushMicrotasks();
      expect(patchedStatuses(), c.name).toEqual([]);
      killWorker(ds);
    }
  });

  it('does NOT cancel the 2s post-terminal settle timer when a screen_update(idle) is suppressed', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    // Suppress a different turn's frame via ordinaryManagedSuppression so the
    // screen_update(idle) breaks out without touching the card.
    const suppressedTurn = 'om_suppressed_replay';
    ds.suppressedFinalOutputTurns = new Map([[suppressedTurn, 1]]);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
    });
    // Suppressed idle frame arrives within the 2s post-terminal window.
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'suppressed idle', status: 'idle', turnId: suppressedTurn, dispatchAttempt: 1,
    });
    await flushMicrotasks();
    // Suppressed frame must not directly PATCH the card.
    expect(patchedStatuses()).toEqual([]);

    // The 2s post-terminal fallback MUST still fire and settle the busy card!
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('does NOT cancel the 2s post-terminal settle timer when streamingCardDisabled skips a substitute turn frame', async () => {
    const ds = makeDs({
      scope: 'chat',
      streamCardId: CARD,
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    const subTurn = 'om_substitute_turn';
    ds.session.replyTargets = {
      [VISIBLE_TURN]: { turnId: VISIBLE_TURN, substitute: false } as any,
      [subTurn]: { turnId: subTurn, substitute: true } as any,
    };
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
    });
    // Substitute turn hits streamingCardDisabled(ds, subTurn) and skips card writes.
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'sub idle', status: 'idle', turnId: subTurn,
    });
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual([]);

    // 2s fallback still fires and heals the visible card to idle.
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('treats residual busy frames from a completed/absorbed silent host as stale, not new live work blocking self-heal', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, SILENT_HOST);

    // Sub-case: absorbed visible turn terminates FIRST (carrying absorbedIntoTurnId=SILENT_HOST)
    // before SILENT_HOST's own terminal arrives. A residual working frame from SILENT_HOST
    // must NOT be misclassified as post-terminal live work!
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
      absorbedIntoTurnId: SILENT_HOST, absorbedIntoDispatchAttempt: 1,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'residual host working', status: 'working', turnId: SILENT_HOST, dispatchAttempt: 1,
    });
    await flushMicrotasks();
    expect(ds.postTerminalLiveWorkAt).toBeUndefined();
    // The host-mismatch branch in frameMatchesCompletedTurn must classify this
    // residual host frame as stale: it must not bind the screen-turn identity
    // (which feeds silent-schedule dashboard state and the status bridge).
    expect(ds.lastScreenTurnId).toBeUndefined();
    expect(ds.lastScreenTurnGeneration).toBeUndefined();

    // 2s fallback still fires cleanly and heals the card to idle.
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('does not let a completed silent host residual busy frame block 60s sweep even without absorbedIntoTurnId', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: VISIBLE_TURN,
      lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, SILENT_HOST);

    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: VISIBLE_TURN, status: 'completed',
    });
    // Residual working frame tagged with already-completed SILENT_HOST.
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'residual host frame', status: 'working', turnId: SILENT_HOST,
    });
    await flushMicrotasks();
    expect(ds.postTerminalLiveWorkAt).toBeUndefined();

    // Fail the 2s settle once so we also exercise the 60s runtime sweep path.
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('transient 503'));
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();

    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });
});

describe('Scenario B: head-of-line dropped turn & analogous drops settle acceptedInputTurns', () => {
  it('worker emitReadyTurns emits turn_input_superseded for HOL-dropped turn, freeing acceptedInputTurns for 2s settle and 60s sweep', async () => {
    const queue = new BridgeTurnQueue();
    const sent: any[] = [];
    const clearedJournals: Array<[string, number | undefined]> = [];

    const scope: Record<string, any> = {
      bridgeQueue: queue,
      journalBridgeTurnClear: (turnId: string, attempt?: number) => clearedJournals.push([turnId, attempt]),
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      dropQueuedTurnRecord: vi.fn(() => false),
      writeCliPidMarker: vi.fn(),
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      workerFinalOutputHandoff: undefined,
      bridgeTurnJournalFilePath: () => undefined,
      readBridgeTurnJournal: () => [],
      finalHandoffAdmissionEnabled: false,
      universalOutputHandoff: undefined,
      readSendMarkers: () => [],
      drainTranscript: () => ({ events: [] }),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    const emitReadyTurns = loadWorkerFunction<(opts?: { explicitTerminalOnly?: boolean }) => void>('emitReadyTurns', scope);

    // Two ordinary turns committed in the same worker generation.
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_turn_2',
      lastScreenStatus: 'working',
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_turn_1' });
    (ds.worker as any).emit('message', {
      type: 'native_input_consumed', turnId: 'om_turn_1', proofKind: 'claude_transcript_user_record',
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_turn_2' });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    // In the worker bridge queue: om_turn_1 started, absorbed a durable turn
    // (attempt=1) mid-turn, produced no assistant text, and om_turn_2 started —
    // triggering a head-of-line drop of om_turn_1 + dropAbsorbedTurns(dur_absorbed).
    // Only the ordinary turn may emit turn_input_superseded; the durable attempt
    // keeps its acceptedInputTurns guard for turn_terminal / durable_expiry_ready.
    queue.mark('om_turn_1', makeFingerprint('first prompt'), 100, 'first prompt');
    queue.mark('dur_absorbed', makeFingerprint('durable mid-turn'), 150, 'durable mid-turn', 1);
    queue.mark('om_turn_2', makeFingerprint('second prompt'), 200, 'second prompt');
    const events: TranscriptEvent[] = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first prompt' } },
      {
        type: 'attachment',
        uuid: 'att1',
        renderedRole: 'system',
        attachment: { type: 'queued_command', prompt: 'durable mid-turn' },
      } as unknown as TranscriptEvent,
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second prompt' } },
    ];
    queue.ingest(events, '/tmp/claude.jsonl');

    emitReadyTurns({ explicitTerminalOnly: true });

    expect(clearedJournals).toContainEqual(['om_turn_1', undefined]);
    expect(clearedJournals).toContainEqual(['dur_absorbed', 1]);
    const supersededMsgs = sent.filter(m => m.type === 'turn_input_superseded');
    expect(supersededMsgs).toEqual([
      expect.objectContaining({
        type: 'turn_input_superseded',
        turnId: 'om_turn_1',
        reason: 'bridge_head_of_line_dropped',
      }),
    ]);
    // No failure user_notify or turn_terminal should be emitted for the dropped turn.
    expect(sent.filter(m => m.type === 'user_notify' || m.type === 'turn_terminal')).toEqual([]);

    // Deliver the worker's turn_input_superseded to the real daemon handler.
    for (const msg of supersededMsgs) {
      (ds.worker as any).emit('message', msg);
    }
    await flushMicrotasks();

    // om_turn_2 is still in flight — must NOT be prematurely released!
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    // Now om_turn_2 completes without a prompt-ready screen_update(idle).
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: 'om_turn_2', status: 'completed',
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);

    // 2s fallback works cleanly (was previously permanently short-circuited).
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('transient 503'));
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(vi.mocked(updateMessage)).toHaveBeenCalledTimes(1);

    // 60s runtime sweep also heals the card cleanly after MIN_AGE (120s).
    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('retires a superseded current turn for the post-terminal settle timer', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_previous_completed',
      lastScreenStatus: 'working',
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_previous_completed' });
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: 'om_previous_completed', status: 'completed',
    });
    await flushMicrotasks();

    ds.currentTurnId = 'om_current_superseded';
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_current_superseded' });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'current working', status: 'working', turnId: 'om_current_superseded',
    });
    await flushMicrotasks();
    expect(ds.postTerminalLiveWorkAt).toBeDefined();

    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_current_superseded', reason: 'bridge_rate_limited',
    });
    await flushMicrotasks();
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
    expect(ds.postTerminalLiveWorkAt).toBeUndefined();

    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(vi.mocked(updateMessage)).toHaveBeenCalledTimes(1);
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('retires an expired current turn for the stale-card sweep before any later terminal', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_current_expired',
      lastScreenStatus: 'working',
      lastTurnTerminalTurnId: 'om_previous_completed',
      lastTurnTerminalStatus: 'completed',
      lastTurnTerminalAt: Date.now(),
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_current_expired' });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'current working', status: 'working', turnId: 'om_current_expired',
    });
    await flushMicrotasks();
    expect(ds.postTerminalLiveWorkAt).toBeDefined();

    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_current_expired', reason: 'bridge_mark_expired', rememberTerminal: false,
    });
    await flushMicrotasks();
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
    expect(ds.postTerminalLiveWorkAt).toBeUndefined();

    ds.lastTurnTerminalAt = Date.now() - 120_000;
    vi.mocked(updateMessage).mockClear();
    expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
    await flushMicrotasks();
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('protects a reconfirmed current execution from sweep before its next working frame', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_reconfirmed_before_frame',
      lastScreenStatus: 'working',
      lastTurnTerminalTurnId: 'om_previous_completed',
      lastTurnTerminalStatus: 'completed',
      lastTurnTerminalAt: Date.now() - 120_000,
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_reconfirmed_before_frame' });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'working before expiry', status: 'working', turnId: 'om_reconfirmed_before_frame',
    });
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_reconfirmed_before_frame', reason: 'bridge_mark_expired', rememberTerminal: false,
    });
    (ds.worker as any).emit('message', {
      type: 'turn_execution_started', turnId: 'om_reconfirmed_before_frame', startedAtMs: Date.now(),
    });
    await flushMicrotasks();
    expect(ds.replyExecutionStarts?.has(JSON.stringify(['om_reconfirmed_before_frame', null]))).toBe(true);

    vi.mocked(updateMessage).mockClear();
    expect(sweepStaleLiveCardStatuses(APP)).toBe(0);
    expect(vi.mocked(updateMessage)).not.toHaveBeenCalled();
    killWorker(ds);
  });

  it('settles exact (turnId, dispatchAttempt) without touching newer retries, ignores stale worker generations, and tombstones duplicates', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_retry_turn',
      lastScreenStatus: 'working',
    });
    // Attempt 1 and attempt 2 exist, plus an attempt-less turn.
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_retry_turn', dispatchAttempt: 1 });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_retry_turn', dispatchAttempt: 2 });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    // Attempt-less supersede must NOT clear numeric attempts AND must NOT write
    // a legacy null tombstone that blocks in-flight numeric retry execution starts.
    const now = Date.now();
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_retry_turn', reason: 'bridge_head_of_line_dropped',
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    (ds.worker as any).emit('message', {
      type: 'turn_execution_started', turnId: 'om_retry_turn', dispatchAttempt: 1, startedAtMs: now - 5,
    });
    expect(ds.replyExecutionStarts?.has(JSON.stringify(['om_retry_turn', 1]))).toBe(true);

    // Exact attempt 1 supersede clears attempt 1 while attempt 2 remains protected.
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_retry_turn', dispatchAttempt: 1, reason: 'bridge_head_of_line_dropped',
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    // Replayed commit ACK for tombstoned attempt 1 cannot resurrect it.
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_retry_turn', dispatchAttempt: 1 });
    // Now settle attempt 2 via turn_terminal — acceptedInputTurns must become completely empty.
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: 'om_retry_turn', dispatchAttempt: 2, status: 'completed',
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);

    // rememberTerminal: false clears the entry without tombstoning so a later
    // confirmed submit for the same ordinary turn can re-register cleanly.
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_reconfirm' });
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_reconfirm', reason: 'bridge_mark_expired', rememberTerminal: false,
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_reconfirm' });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    (ds.worker as any).emit('message', {
      type: 'turn_terminal', sessionId: SESSION, turnId: 'om_reconfirm', status: 'completed',
    });
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);

    // Stale worker generation must be ignored.
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_gen_guard' });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    const nextGen = (ds.workerGeneration ?? 0) + 1;
    ds.workerGeneration = nextGen;
    ds.session.workerGeneration = nextGen;
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_gen_guard', reason: 'bridge_head_of_line_dropped',
    });
    // Still present under the prior generation map entry (ignored by stale handler).
    expect(ds.acceptedInputTurns?.has('om_gen_guard\0')).toBe(true);
    killWorker(ds);
  });

  it('also emits turn_input_superseded when dropFailedBridgeMark drops an ordinary non-durable mark', () => {
    const queue = new BridgeTurnQueue();
    const codexQueue = new CodexBridgeQueue();
    const sent: any[] = [];
    queue.mark('om_failed_ordinary', makeFingerprint('hello'), 100, 'hello');
    queue.mark('om_failed_durable', makeFingerprint('durable'), 100, 'durable', 1);

    const scope: Record<string, any> = {
      structuredTurnsWithSubmitNotice: new Set<string>(),
      bridgeQueue: queue,
      codexBridgeQueue: codexQueue,
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    const dropFailedBridgeMark = loadWorkerFunction<(id?: string, attempt?: number) => void>('dropFailedBridgeMark', scope);

    // Ordinary turn: emits turn_input_superseded (rememberTerminal: false).
    dropFailedBridgeMark('om_failed_ordinary', undefined);
    // Durable turn: settled by emitDurableTerminal -> turn_terminal instead.
    dropFailedBridgeMark('om_failed_durable', 1);

    expect(sent).toEqual([{
      type: 'turn_input_superseded',
      turnId: 'om_failed_ordinary',
      reason: 'submit_failed_bridge_mark_dropped',
      rememberTerminal: false,
    }]);
  });

  it('also emits turn_input_superseded when emitReadyTurns skips a rate-limited turn', () => {
    const queue = new BridgeTurnQueue();
    const sent: any[] = [];
    const scope: Record<string, any> = {
      bridgeQueue: queue,
      bridgeJsonlPath: '/tmp/claude.jsonl',
      journalBridgeTurnClear: vi.fn(),
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      dropQueuedTurnRecord: vi.fn(() => false),
      writeCliPidMarker: vi.fn(),
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      workerFinalOutputHandoff: undefined,
      bridgeTurnJournalFilePath: () => undefined,
      readBridgeTurnJournal: () => [],
      finalHandoffAdmissionEnabled: false,
      universalOutputHandoff: undefined,
      readSendMarkers: () => [],
      rememberTurnLinkRefMode: vi.fn(),
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send' as const,
      shouldSuppressBridgeEmit: () => false,
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      isFinalBridgeSendMarker: () => false,
      notifyExplicitRepliesObserved: vi.fn(),
      drainTranscript: () => ({ events: [] }),
      followUpReplyEnabled: () => false,
      joinAssistantText: () => '',
      trailingAssistantText: () => '',
      isClaudeMemoryToolUse: () => false,
      hasTrailingBridgeSentinelLine: () => false,
      bridgeGateInputForTurn: () => ({}),
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      isBridgeNothingToSendFinal: () => false,
      bridgePostText: vi.fn(),
      noteHostFinalCarried: vi.fn(),
      liveFoldedReplyUuids: new Set(),
      emitTurnTerminal: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    const emitReadyTurns = loadWorkerFunction<(opts?: { explicitTerminalOnly?: boolean }) => void>('emitReadyTurns', scope);

    queue.mark('om_rate_limited', makeFingerprint('limited prompt'), 100, 'limited prompt');
    queue.mark('dur_rate_limited', makeFingerprint('durable limited prompt'), 200, 'durable limited prompt', 1);
    queue.ingest([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'limited prompt' } },
      {
        type: 'assistant', uuid: 'a-rl', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
        message: { role: 'assistant', content: [], stop_reason: 'stop_sequence' },
      } as TranscriptEvent,
      { type: 'system', subtype: 'turn_duration', uuid: 'd1' },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'durable limited prompt' } },
      {
        type: 'assistant', uuid: 'a-rl-2', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
        message: { role: 'assistant', content: [], stop_reason: 'stop_sequence' },
      } as TranscriptEvent,
      { type: 'system', subtype: 'turn_duration', uuid: 'd2' },
    ], '/tmp/claude.jsonl');

    emitReadyTurns({ explicitTerminalOnly: true });

    // Ordinary turn emits turn_input_superseded; durable turn keeps its guard
    // for turn_terminal / durable_expiry_ready.
    expect(sent).toEqual([{
      type: 'turn_input_superseded',
      turnId: 'om_rate_limited',
      reason: 'bridge_rate_limited',
    }]);
  });

  it('also emits turn_input_superseded when bridgeIngest prunes expired ordinary marks, without releasing durable attempts', () => {
    const queue = new BridgeTurnQueue();
    const sent: any[] = [];
    queue.mark('om_expired_mark', makeFingerprint('lost prompt'), Date.now() - 300_000, 'lost prompt');
    queue.mark('dur_expired_mark', makeFingerprint('lost durable'), Date.now() - 300_000, 'lost durable', 1);

    const scope: Record<string, any> = {
      bridgeQueue: queue,
      BRIDGE_PENDING_TURN_TTL_MS: 120_000,
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
      drainSecondaryPaths: vi.fn(),
      bridgeProbeOpenSessionIds: vi.fn(),
      maybeFollowSessionRotationViaPid: () => 'unavailable',
      maybeSwitchBridgeJsonl: () => false,
      shouldRunQuietRotation: () => false,
      bridgeJsonlPath: undefined,
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    const bridgeIngest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    bridgeIngest();

    expect(sent).toEqual([{
      type: 'turn_input_superseded',
      turnId: 'om_expired_mark',
      reason: 'bridge_mark_expired',
      rememberTerminal: false,
    }]);
  });

  it('also emits turn_input_superseded when pruneExpiredStructuredHeadsAndEmit expires an ordinary non-durable head', () => {
    const sent: any[] = [];
    const dropped = [
      { turnId: 'om_struct_expired', started: false },
      { turnId: 'om_struct_durable', dispatchAttempt: 1, started: false },
      { turnId: 'codex-local-1', isLocal: true, started: false },
    ];
    const scope: Record<string, any> = {
      holdStructuredStartLeasesWhileCliStarting: vi.fn(),
      holdStructuredStartLeasesWhileCliHoldsInput: vi.fn(),
      holdStructuredStartLeaseWhileDriverAwaitsInput: vi.fn(),
      codexBridgeQueue: new CodexBridgeQueue(),
      emitReadyCodexTurns: vi.fn(),
      pruneExpiredPreStartHeadsAndEmit: (_q: unknown, _e: unknown, _now: unknown, onDropped: (t: any[]) => void) => {
        onDropped(dropped);
        return dropped;
      },
      rpcTurnOwnerKey: (id: { turnId: string; dispatchAttempt?: number }) => `${id.turnId}|${id.dispatchAttempt ?? '-'}`,
      rpcLifecycleFailClosedOwners: new Map(),
      clearRpcLifecycleFailClosedOwner: vi.fn(),
      clearAwaitingRpcActivation: vi.fn(),
      sameRpcGeneration: vi.fn(),
      deferredFreshRpcTurn: undefined,
      codexRpcEngine: undefined,
      cliSpawnGeneration: 1,
      cliRestartInProgress: false,
      emitTurnTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      restartCliProcess: vi.fn(),
      uncollectedTurnsNeedingNotice,
      structuredTurnsWithSubmitNotice: new Set<string>(),
      submitFailureChains: { has: () => false },
      submitActivityEvidenceSince: () => undefined,
      inputDeliveryEvidence: new InputDeliveryEvidenceTracker(),
      notifyUncollectedStructuredTurns: vi.fn(),
      uncollectedStructuredTurnNotice: () => 'uncollected',
      redriveRejectedStructuredReady: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    const prune = loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', scope);

    expect(prune('test')).toBe(true);
    expect(sent.filter(m => m.type === 'turn_input_superseded')).toEqual([{
      type: 'turn_input_superseded',
      turnId: 'om_struct_expired',
      reason: 'structured_pre_start_expired',
      rememberTerminal: false,
    }]);
  });

  it('blocks late starts for terminal-like attempt-less supersession without fencing numeric retries', async () => {
    for (const withPriorStart of [false, true]) {
      const turnId = withPriorStart ? 'om_late_after_start' : 'om_late_without_start';
      const ds = setupDs({ currentTurnId: turnId });
      (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId });
      if (withPriorStart) {
        (ds.worker as any).emit('message', {
          type: 'turn_execution_started', turnId, startedAtMs: Date.now() - 100,
        });
      }
      (ds.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId, reason: 'bridge_head_of_line_dropped',
      });
      (ds.worker as any).emit('message', {
        type: 'turn_execution_started', turnId, startedAtMs: Date.now(),
      });
      await flushMicrotasks();
      const execution = ds.replyExecutionStarts?.get(JSON.stringify([turnId, null]));
      expect(execution === undefined || execution.completedByTerminal === true, `withPriorStart=${withPriorStart}`).toBe(true);

      // The exact attempt-less tombstone is not the legacy null wildcard: an
      // in-flight numeric retry of the same logical turn must still be recorded.
      (ds.worker as any).emit('message', {
        type: 'turn_execution_started', turnId, dispatchAttempt: 1, startedAtMs: Date.now(),
      });
      expect(ds.replyExecutionStarts?.has(JSON.stringify([turnId, 1]))).toBe(true);
      killWorker(ds);
    }

    const ds = setupDs({ currentTurnId: 'om_reconfirmable_start' });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_reconfirmable_start' });
    (ds.worker as any).emit('message', {
      type: 'turn_input_superseded', turnId: 'om_reconfirmable_start', reason: 'bridge_mark_expired', rememberTerminal: false,
    });
    (ds.worker as any).emit('message', {
      type: 'turn_execution_started', turnId: 'om_reconfirmable_start', startedAtMs: Date.now(),
    });
    await flushMicrotasks();
    expect(ds.replyExecutionStarts?.has(JSON.stringify(['om_reconfirmable_start', null]))).toBe(true);
    killWorker(ds);
  });

  it('settles cli_fenced only after teardown acknowledgement succeeds, while retaining failure and settling queued_removed', async () => {
    const ds = setupDs({
      streamCardId: CARD,
      currentTurnId: 'om_live_after_expiry',
      lastScreenStatus: 'working',
    });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'dur_queued', dispatchAttempt: 1 });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'dur_fenced_ok', dispatchAttempt: 2 });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'dur_fenced_failed', dispatchAttempt: 3 });
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    durableExpiryAcknowledged = true;
    (ds.worker as any).emit('message', {
      type: 'durable_expiry_ready',
      sessionId: SESSION,
      turnId: 'dur_fenced_ok',
      dispatchAttempt: 2,
      disposition: 'cli_fenced',
    });
    await flushMicrotasks();
    expect(durableExpiryReadyMock).toHaveReturnedWith(true);
    expect(ds.acceptedInputTurns?.has('dur_fenced_ok\u00002')).toBe(false);

    durableExpiryAcknowledged = false;
    (ds.worker as any).emit('message', {
      type: 'durable_expiry_ready',
      sessionId: SESSION,
      turnId: 'dur_fenced_failed',
      dispatchAttempt: 3,
      disposition: 'cli_fenced',
    });
    await flushMicrotasks();
    expect(durableExpiryReadyMock).toHaveReturnedWith(false);
    expect(ds.acceptedInputTurns?.has('dur_fenced_failed\u00003')).toBe(true);

    (ds.worker as any).emit('message', {
      type: 'durable_expiry_ready',
      sessionId: SESSION,
      turnId: 'dur_queued',
      dispatchAttempt: 1,
      disposition: 'queued_removed',
    });
    await flushMicrotasks();
    expect(ds.acceptedInputTurns?.has('dur_queued\u00001')).toBe(false);
    expect(ds.acceptedInputTurns?.has('dur_fenced_failed\u00003')).toBe(true);
    killWorker(ds);
  });

  it('worker sessionEventMetadata strips runtime/execution scopes for turn_input_superseded and SessionController admits live worker while rejecting stale worker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-superseded-'));
    const appId = 'cli_a1234567890';
    const store = new SessionContractStore(dir, appId);
    try {
      const ref = { appId, sessionId: SESSION };
      const ds = {
        larkAppId: appId,
        chatId: 'oc_chat',
        session: { sessionId: SESSION, larkAppId: appId, status: 'active' },
        cliReadyGeneration: 0,
      } as DaemonSession;
      const controller = new SessionController(ds, store);
      const workerRef = controller.bindWorker(1).worker;
      const execution = controller.admitInput('om_turn_1');
      expect(store.execution(ref, execution.executionId)?.phase).toBe('queued');
      const staleWorker = { workerId: 'w-stale', generation: 0, pid: 9999 };
      const gateway = new SessionEventGateway(store, ref);

      const sessionEventMetadata = loadWorkerFunction<(msg: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: {
          physicalExitOrigin: () => undefined,
          liveProcessOrigin: () => undefined,
          capture: () => undefined,
          origin: () => undefined,
          executionForTurn: () => ({ executionId: 'ex-1', turnId: 'om_turn_1' }),
          envelope: () => ({
            version: 2 as const,
            eventId: `${workerRef.workerId}:2`,
            sequence: 2,
            session: ref,
            producer: workerRef,
            bindingId: 'b-1',
            scope: {
              runtime: { runtimeId: 'rt-1', bindingId: 'b-1', epoch: 1 },
              execution: { executionId: 'ex-1', turnId: 'om_turn_1' },
              operationId: 'op-1',
            },
          }),
        },
        isStructuredNoticeProtocolMessage: () => false,
        activeRestartAttemptId: undefined,
      });

      const stamped = sessionEventMetadata({
        type: 'turn_input_superseded',
        turnId: 'om_turn_1',
        reason: 'bridge_head_of_line_dropped',
      });
      expect(stamped.sessionContract.scope).toEqual({});
      expect(stamped.sessionContract.bindingId).toBeUndefined();

      expect(gateway.admit('turn_input_superseded', stamped.sessionContract, workerRef).kind).toBe('worker');
      expect(controller.ingest(stamped, workerRef).kind).toBe('worker');
      expect(store.execution(ref, execution.executionId)).toMatchObject({
        phase: 'cancelled',
        terminal: { status: 'cancelled', evidence: 'worker_superseded', errorCode: 'bridge_head_of_line_dropped' },
      });
      expect(controller.ingest(stamped, staleWorker).kind).toBe('reject');

      const reconfirmed = controller.admitInput('om_turn_reconfirm');
      const reconfirmable = {
        ...stamped,
        turnId: 'om_turn_reconfirm',
        reason: 'bridge_mark_expired',
        rememberTerminal: false,
        sessionContract: {
          ...stamped.sessionContract,
          eventId: `${workerRef.workerId}:3`,
          sequence: 3,
        },
      };
      expect(controller.ingest(reconfirmable, workerRef).kind).toBe('worker');
      expect(store.execution(ref, reconfirmed.executionId)?.phase).toBe('queued');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists a fixed diagnostic when the exact no-receipt mark drops before its lease', async () => {
    const turnId = 'om_deferred_no_receipt';
    const rawFrame = { viewport: '■ unexpected status 403: never-persist-provider-body', cursor: { x: 2, y: 1 }, pane: 'same' };
    const before = { ...rawFrame, viewport: 'empty' };
    const detail = 'Provider API access denied (HTTP 403)';
    const getSession = vi.mocked(sessionStore.getSession);
    getSession.mockReturnValue({ status: 'active' } as any);
    const ds = setupDs({ currentTurnId: turnId });
    const q = new CodexBridgeQueue();
    q.mark(turnId, 'exact input', Date.now());
    q.beginSubmitVerification(turnId, Date.now());
    q.finishSubmitVerification(turnId, Date.now());
    const mark = q.peek()[0]!;
    const classify = armPreStartDiagnostic(before, 'exact input');
    const events: string[] = [];
    const drop = loadWorkerFunction<(turnId: string, attempt: undefined, diagnose: boolean) => void>('dropFailedBridgeMark', {
      structuredTurnsWithSubmitNotice: new Set(), bridgeQueue: new BridgeTurnQueue(), codexBridgeQueue: q,
      preStartDiagnosticReaders: new WeakMap([[mark, () => classify(rawFrame)]]),
      emitReadyCodexTurns: () => events.push('drain'),
      // The R3 strict final-evidence gate runs on the drop path too; no send
      // markers here, so the legacy diagnostic interruption still applies.
      sessionId: SESSION,
      lastInitConfig: { chatId: 'oc_chat', rootMessageId: 'om_root' },
      inputDeliveryEvidence: { writeStartedAtMs: () => 0 },
      readSendMarkers: () => [],
      send: (msg: unknown) => {
        expect(JSON.stringify(msg)).not.toContain('never-persist-provider-body');
        events.push('settlement');
        (ds.worker as any).emit('message', msg);
      },
      log: vi.fn(),
    });
    try {
      (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId });
      // This removal happens while the real queue still has a live lease.
      expect(q.pruneExpiredPreStartHeads()).toEqual([]);
      drop(turnId, undefined, true);
      await flushMicrotasks();
      expect(events).toEqual(['settlement', 'drain']);
      expect(hasUnsettledAcceptedInput(ds)).toBe(false);
      expect(ds.session.lastTurn).toMatchObject({ turnId, outcome: 'interrupted', errorCode: 'no_transcript_start', detail });
      const idle = { ...ds.session, status: 'idle' };
      expect(deriveSessionTaskStatus(idle)).toMatchObject({ kind: 'needs_you', reason: 'interrupted', detail });
      expect(deriveSessionTaskStatus({ ...idle, lastMessageAt: ds.session.lastTurn!.at + 1 })).toEqual({ kind: 'idle' });
    } finally {
      getSession.mockReset();
      killWorker(ds);
    }
  });

  it('discards replaced-child tail replies and releases an in-flight read on disconnect', async () => {
    const ds = makeDs();
    const first = ds.worker as any;
    first.connected = true;
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const pending = readWorkerObserveTerminalTail(ds, 2);
    const query = first.send.mock.calls[0]?.[0];
    expect(query).toMatchObject({ type: 'observe_terminal_tail', sessionId: SESSION, lines: 2 });
    await expect(readWorkerObserveTerminalTail(ds, 2)).resolves.toBeUndefined();

    const replacement = makeFakeWorker();
    replacement.connected = true;
    ds.worker = replacement;
    ds.session.workerGeneration = ds.workerGeneration = 2;
    first.emit('message', { ...query, type: 'observe_terminal_tail_result', lines: ['stale-pane'] });
    await expect(pending).resolves.toBeUndefined();
    const next = readWorkerObserveTerminalTail(ds, 2);
    const nextQuery = replacement.send.mock.calls[0]?.[0];
    expect(nextQuery).toMatchObject({ type: 'observe_terminal_tail' });
    replacement.emit('disconnect');
    await expect(next).resolves.toBeUndefined();
    const final = readWorkerObserveTerminalTail(ds, 2);
    const finalQuery = replacement.send.mock.calls[1]?.[0];
    expect(finalQuery.requestId).not.toBe(nextQuery.requestId);
    replacement.emit('message', { ...finalQuery, type: 'observe_terminal_tail_result', lines: ['current-pane'] });
    await expect(final).resolves.toEqual(['current-pane']);
  });

  it('persists interrupted/no_transcript_start only for an ordinary pre-start expiry of the exact current turn', async () => {
    const getSession = vi.mocked(sessionStore.getSession);
    const updateSession = vi.mocked(sessionStore.updateSession);
    // The handler test harness mocks the store without rows; the outcome commit
    // requires an active stored row, mirroring the production guard.
    getSession.mockReturnValue({ status: 'active' } as any);
    const expiryWrites = () => updateSession.mock.calls
      .map(call => call[0] as { lastTurn?: { errorCode?: string } })
      .filter(session => session.lastTurn?.errorCode === 'no_transcript_start');

    try {
      // Positive: ordinary (attempt-less) current turn, pre-start lease expiry.
      const ds = setupDs({ streamCardId: CARD, currentTurnId: 'om_lease_expiry', lastScreenStatus: 'working' });
      (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_lease_expiry' });
      updateSession.mockClear();
      (ds.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId: 'om_lease_expiry',
        reason: 'structured_pre_start_expired', rememberTerminal: false,
      });
      await flushMicrotasks();
      expect(hasUnsettledAcceptedInput(ds)).toBe(false);
      expect(expiryWrites()).toHaveLength(1);
      expect(expiryWrites()[0]!.lastTurn).toMatchObject({
        turnId: 'om_lease_expiry', outcome: 'interrupted', errorCode: 'no_transcript_start',
      });
      killWorker(ds);

      // Negative: the lease expired on a turn that is no longer the exact current turn.
      const ds2 = setupDs({ streamCardId: CARD, currentTurnId: 'om_running_next', lastScreenStatus: 'working' });
      (ds2.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_stale_expiry' });
      updateSession.mockClear();
      (ds2.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId: 'om_stale_expiry',
        reason: 'structured_pre_start_expired', rememberTerminal: false,
      });
      await flushMicrotasks();
      expect(expiryWrites()).toEqual([]);
      killWorker(ds2);

      // Negative: durable attempts keep their own ambiguous terminal settlement.
      const ds3 = setupDs({ streamCardId: CARD, currentTurnId: 'om_durable_expiry', lastScreenStatus: 'working' });
      (ds3.worker as any).emit('message', {
        type: 'turn_input_committed', turnId: 'om_durable_expiry', dispatchAttempt: 1,
      });
      updateSession.mockClear();
      (ds3.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId: 'om_durable_expiry', dispatchAttempt: 1,
        reason: 'structured_pre_start_expired', rememberTerminal: false,
      });
      await flushMicrotasks();
      expect(expiryWrites()).toEqual([]);
      killWorker(ds3);

      // Negative: other superseded reasons never write this outcome for the current turn.
      const ds4 = setupDs({ streamCardId: CARD, currentTurnId: 'om_rate_limited', lastScreenStatus: 'working' });
      (ds4.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_rate_limited' });
      updateSession.mockClear();
      (ds4.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId: 'om_rate_limited', reason: 'bridge_rate_limited',
      });
      await flushMicrotasks();
      expect(expiryWrites()).toEqual([]);
      killWorker(ds4);

      // Negative: a supersession carrying verified precise botmux-send final
      // delivery evidence must not project no_transcript_start (the turn was
      // already answered out of the transcript path).
      const ds5 = setupDs({ streamCardId: CARD, currentTurnId: 'om_final_send_guard', lastScreenStatus: 'working' });
      (ds5.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'om_final_send_guard' });
      updateSession.mockClear();
      (ds5.worker as any).emit('message', {
        type: 'turn_input_superseded', turnId: 'om_final_send_guard',
        reason: 'structured_pre_start_expired', rememberTerminal: false, finalSendDelivered: true,
      });
      await flushMicrotasks();
      expect(expiryWrites()).toEqual([]);
      expect(ds5.session.lastTurn).toBeUndefined();
      killWorker(ds5);
    } finally {
      getSession.mockReset();
    }
  });

  const strictFinalMarker = (turnId: string, overrides: Record<string, unknown> = {}) => ({
    sentAtMs: Date.now(),
    sessionId: SESSION,
    turnId,
    dispatchAttempt: undefined,
    responseKind: 'final',
    deliveryKind: 'current_session_send',
    targetChatId: 'oc_chat',
    targetRootMessageId: 'om_root',
    ...overrides,
  });

  const pruneScopeWithMarker = (ds: DaemonSession, turnId: string, marker: unknown, notifySpy: ReturnType<typeof vi.fn>) => ({
    holdStructuredStartLeasesWhileCliStarting: vi.fn(),
    holdStructuredStartLeasesWhileCliHoldsInput: vi.fn(),
    holdStructuredStartLeaseWhileDriverAwaitsInput: vi.fn(),
    codexBridgeQueue: new CodexBridgeQueue(),
    emitReadyCodexTurns: vi.fn(),
    // The queue-level prune boundary is stubbed to deliver the expired head;
    // the real worker prune function (with its settlement/notice wiring) runs.
    pruneExpiredPreStartHeadsAndEmit: (_q: unknown, _e: unknown, _now: unknown, onDropped: (t: any[]) => void) => {
      const expiredTurn = { turnId, dispatchAttempt: undefined, isLocal: false, passedBySuccessor: false } as any;
      onDropped([expiredTurn]);
      return [expiredTurn];
    },
    rpcTurnOwnerKey: (id: { turnId: string; dispatchAttempt?: number }) => `${id.turnId}|${id.dispatchAttempt ?? '-'}`,
    rpcLifecycleFailClosedOwners: new Map(),
    clearRpcLifecycleFailClosedOwner: vi.fn(),
    clearAwaitingRpcActivation: vi.fn(),
    sameRpcGeneration: vi.fn(),
    deferredFreshRpcTurn: undefined,
    codexRpcEngine: undefined,
    cliSpawnGeneration: 1,
    cliRestartInProgress: false,
    emitTurnTerminal: vi.fn(),
    retireStructuredTurnAttribution: vi.fn(),
    restartCliProcess: vi.fn(),
    uncollectedTurnsNeedingNotice,
    structuredTurnsWithSubmitNotice: new Set<string>(),
    submitFailureChains: { has: () => false },
    sessionId: SESSION,
    lastInitConfig: { chatId: 'oc_chat', rootMessageId: 'om_root' },
    inputDeliveryEvidence: { writeStartedAtMs: () => 0 },
    readSendMarkers: () => (marker ? [marker] : []),
    // The restored NOTICE suppression keeps the broad activity selector; the
    // state gate under test uses the strict marker predicate above.
    submitActivityEvidenceSince: () => 'botmux-send',
    notifyUncollectedStructuredTurns: notifySpy,
    uncollectedStructuredTurnNotice: () => 'uncollected',
    redriveRejectedStructuredReady: vi.fn(),
    send: (msg: any) => {
      (ds.worker as any).emit('message', msg);
    },
    log: vi.fn(),
  });

  it('worker prune encodes a precise own-thread final send and the daemon skips the interruption', async () => {
    // R1 regression (tightened in R3): an exact-turn, responseKind=final marker
    // delivered to the same chat/topic is the answered-turn evidence that must
    // carry finalSendDelivered and suppress the no_transcript_start projection.
    const turnId = 'om_sent_during_receipt_probe';
    const getSession = vi.mocked(sessionStore.getSession);
    getSession.mockReturnValue({ status: 'active' } as any);
    const ds = setupDs({ streamCardId: CARD, currentTurnId: turnId, lastScreenStatus: 'working' });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId });
    vi.mocked(sessionStore.updateSession).mockClear();

    const sent: any[] = [];
    const notifySpy = vi.fn();
    const scope = pruneScopeWithMarker(ds, turnId, strictFinalMarker(turnId), notifySpy);
    scope.send = (msg: any) => {
      sent.push(msg);
      (ds.worker as any).emit('message', msg);
    };
    const prune = loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', scope);
    try {
      expect(prune('test')).toBe(true);
      await flushMicrotasks();

      const superseded = sent.find(m => m.type === 'turn_input_superseded' && m.turnId === turnId);
      expect(superseded).toMatchObject({
        type: 'turn_input_superseded',
        reason: 'structured_pre_start_expired',
        finalSendDelivered: true,
        rememberTerminal: false,
      });
      // The evidence turn is suppressed from the uncollected-notice list.
      expect(notifySpy).toHaveBeenCalledWith([]);
      // The daemon must not persist the wrong interrupted projection.
      expect(ds.session.lastTurn).toBeUndefined();
      const writes = vi.mocked(sessionStore.updateSession).mock.calls
        .map(call => call[0] as { lastTurn?: { errorCode?: string } })
        .filter(session => session.lastTurn?.errorCode === 'no_transcript_start');
      expect(writes).toEqual([]);
    } finally {
      getSession.mockReset();
      killWorker(ds);
    }
  });

  it('does not encode finalSendDelivered for progress, auxiliary or detoured final markers', async () => {
    // R2 P2: the broad activity selector accepted non-final kinds and
    // cross-chat finals. For the state-write gate only an exact own-thread
    // final counts; each negative case must leave the interrupted projection.
    const turnId = 'om_progress_not_final';
    const getSession = vi.mocked(sessionStore.getSession);
    getSession.mockReturnValue({ status: 'active' } as any);
    const negativeMarkers: Array<[string, any]> = [
      ['progress', strictFinalMarker(turnId, { responseKind: 'progress' })],
      ['auxiliary', strictFinalMarker(turnId, { responseKind: 'auxiliary' })],
      ['detoured-final-other-chat', strictFinalMarker(turnId, {
        deliveryKind: 'detoured_send', targetChatId: 'oc_other', targetRootMessageId: 'om_other',
      })],
      ['current-session-send-other-root', strictFinalMarker(turnId, {
        deliveryKind: 'current_session_send', targetChatId: 'oc_chat', targetRootMessageId: 'om_other',
      })],
    ];
    try {
      for (const [label, marker] of negativeMarkers) {
        const ds = setupDs({ streamCardId: CARD, currentTurnId: turnId, lastScreenStatus: 'working' });
        (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId });
        const sent: any[] = [];
        const scope = pruneScopeWithMarker(ds, turnId, marker, vi.fn());
        scope.send = (msg: any) => {
          sent.push(msg);
          (ds.worker as any).emit('message', msg);
        };
        const prune = loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', scope);
        expect(prune('test'), label).toBe(true);
        await flushMicrotasks();

        const superseded = sent.find(m => m.type === 'turn_input_superseded' && m.turnId === turnId);
        expect(superseded, label).toMatchObject({ reason: 'structured_pre_start_expired', rememberTerminal: false });
        expect(superseded?.finalSendDelivered, label).toBeUndefined();
        // The current task was not finally answered: the normal interruption
        // projection still lands (other settlement order unchanged).
        expect(ds.session.lastTurn, label).toMatchObject({
          turnId, outcome: 'interrupted', errorCode: 'no_transcript_start',
        });
        killWorker(ds);
      }
    } finally {
      getSession.mockReset();
    }
  });

  it('carries strict final-send evidence on a diagnostic submit-failed drop and the daemon skips the interruption', async () => {
    // R2 supplementary P2: dropFailedBridgeMark's submit_failed entry must use
    // the same strict evidence; an exact own-thread final plus a 403 diagnostic
    // must not re-project the answered turn as no_transcript_start.
    const turnId = 'om_deferred_final_already_sent';
    const rawFrame = { viewport: '■ unexpected status 403: never-persist-provider-body', cursor: { x: 2, y: 1 }, pane: 'same' };
    const before = { ...rawFrame, viewport: 'empty' };
    const getSession = vi.mocked(sessionStore.getSession);
    getSession.mockReturnValue({ status: 'active' } as any);
    const ds = setupDs({ currentTurnId: turnId });
    const q = new CodexBridgeQueue();
    q.mark(turnId, 'exact input', Date.now());
    q.beginSubmitVerification(turnId, Date.now());
    q.finishSubmitVerification(turnId, Date.now());
    const mark = q.peek()[0]!;
    const classify = armPreStartDiagnostic(before, 'exact input');
    const sent: any[] = [];
    const drop = loadWorkerFunction<(turnId: string, attempt: undefined, diagnose: boolean) => void>('dropFailedBridgeMark', {
      structuredTurnsWithSubmitNotice: new Set(),
      bridgeQueue: new BridgeTurnQueue(),
      codexBridgeQueue: q,
      preStartDiagnosticReaders: new WeakMap([[mark, () => classify(rawFrame)]]),
      emitReadyCodexTurns: vi.fn(),
      sessionId: SESSION,
      cliSpawnGeneration: 1,
      lastInitConfig: { chatId: 'oc_chat', rootMessageId: 'om_root' },
      inputDeliveryEvidence: { writeStartedAtMs: () => 0 },
      readSendMarkers: () => [strictFinalMarker(turnId)],
      send: (msg: unknown) => {
        sent.push(msg);
        (ds.worker as any).emit('message', msg);
      },
      log: vi.fn(),
    });
    try {
      (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId });
      vi.mocked(sessionStore.updateSession).mockClear();
      drop(turnId, undefined, true);
      await flushMicrotasks();
      const superseded = sent.find(m => m.type === 'turn_input_superseded' && m.turnId === turnId);
      expect(superseded).toMatchObject({
        reason: 'submit_failed_bridge_mark_dropped',
        preStartDiagnostic: 'permission',
        finalSendDelivered: true,
        rememberTerminal: false,
      });
      expect(hasUnsettledAcceptedInput(ds)).toBe(false);
      expect(ds.session.lastTurn).toBeUndefined();
      const writes = vi.mocked(sessionStore.updateSession).mock.calls
        .map(call => call[0] as { lastTurn?: { errorCode?: string } })
        .filter(session => session.lastTurn?.errorCode === 'no_transcript_start');
      expect(writes).toEqual([]);
    } finally {
      getSession.mockReset();
      killWorker(ds);
    }
  });
});

describe('direct-submit provenance vs restart recovery silence', () => {
  it.each([
    ['explicit nativeWake flag', { nativeWake: true }],
    ['native-wake id prefix (older worker)', { directSubmitId: 'native-wake:req-p2-1' }],
  ])('automatic native wake (%s) keeps the recovery fence and posts no card', async (_label, provenance) => {
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: SILENT_HOST, lastTurnTerminalTurnId: SILENT_HOST, lastTurnTerminalStatus: 'completed',
      suppressRecoveryCard: true, lastScreenStatus: 'idle',
    });
    armSilentScheduledTurn(ds, SILENT_HOST);
    sessionReplyMock.mockClear();
    (ds.worker as any).emit('message', { type: 'direct_submit_started', at: Date.now(), ...provenance });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wake', status: 'working', directSubmit: true, turnId: undefined, ...provenance,
    });
    await flushMicrotasks();
    expect(ds.suppressRecoveryCard).toBe(true);
    expect(sessionReplyMock.mock.calls.length).toBe(0);
    killWorker(ds);
  });

  it('a pre-prompt-ready human direct submit advances the non-silent seq before any working frame', async () => {
    const HUMAN = 'om_human_done';
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: HUMAN,
      lastScreenStatus: 'working',
    });
    noteNonSilentTurnActivity(ds);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: HUMAN, status: 'completed' });
    // Silent scheduled turn dispatches and owns currentTurnId.
    armSilentScheduledTurn(ds, SILENT_HOST);
    ds.currentTurnId = SILENT_HOST;
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: SILENT_HOST, status: 'completed' });
    sessionReplyMock.mockClear();
    // Pre-prompt-ready human submit: only direct_submit_started, no tagged working frame.
    (ds.worker as any).emit('message', { type: 'direct_submit_started', at: Date.now(), directSubmitId: 'web-human-p2-2' });
    ds.currentTurnId = undefined;
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'human working', status: 'working', turnId: undefined });
    await flushMicrotasks();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    killWorker(ds);
  });
});

describe('native wake pre-ready attribution vs old silent idle tail overlap', () => {
  it('shows the native-wake working frame but keeps the not-yet-arrived old silent idle tail quiet', async () => {
    const S = SILENT_HOST;
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    sessionReplyMock.mockClear();
    // Pre-prompt-ready native wake: only direct_submit_started.
    (ds.worker as any).emit('message', { type: 'direct_submit_started', at: Date.now(), nativeWake: true, directSubmitId: 'native-wake:req-noready' });
    // Ordinary untagged working frame from the periodic sampler.
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'wake working', status: 'working', turnId: undefined });
    await flushMicrotasks();
    expect(sessionReplyMock.mock.calls.length).toBe(1);
    // The old silent idle tail arrives after the native wake started.
    sessionReplyMock.mockClear();
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'old tail idle', status: 'idle', turnId: undefined });
    await flushMicrotasks();
    expect(sessionReplyMock.mock.calls.length).toBe(0);
    killWorker(ds);
  });
});

describe('pre-prompt-ready native wake owns its working+idle card episode', () => {
  it('POSTs working, PATCHes its own idle to idle, and leaves the old silent tail untouched', async () => {
    const S = SILENT_HOST;
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    await flushMicrotasks();
    sessionReplyMock.mockClear();
    vi.mocked(updateMessage).mockClear();
    vi.mocked(deleteMessage).mockClear();

    // Pre-prompt-ready native wake: only the started event, no tagged working frame.
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true, directSubmitId: 'native-wake:cont-1',
    });
    await flushMicrotasks();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wake working', status: 'working', turnId: undefined,
      directSubmitId: 'native-wake:cont-1',
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);

    // The wake's own plain idle must close the card back to idle (the card exists,
    // so this is a PATCH, not a new POST).
    vi.mocked(updateMessage).mockClear();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wake idle', status: 'idle', turnId: undefined,
      directSubmitId: 'native-wake:cont-1',
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(patchedStatuses()).toContain('idle');

    // The old silent S late idle is a second, edge-less idle: it must not PATCH
    // the native card again even after the debounce window, nor recall anything.
    vi.mocked(updateMessage).mockClear();
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'S late idle', status: 'idle', turnId: undefined });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2_600);
    expect(patchedStatuses()).toEqual([]);
    expect(vi.mocked(deleteMessage)).not.toHaveBeenCalled();
    killWorker(ds);
  });

  it('keeps old S idle silent before the identified native episode closes its own card', async () => {
    const S = SILENT_HOST;
    const episodeId = 'native-wake:order-episode-1';
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true, episodePropagation: true, directSubmitId: episodeId,
    });
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'native still working', status: 'working', turnId: undefined, directSubmitId: episodeId,
    });
    await flushMicrotasks();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    vi.mocked(updateMessage).mockClear();
    vi.mocked(deleteMessage).mockClear();

    // Emission identity, not arrival order, distinguishes the two idle tails.
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'old S late idle', status: 'idle', turnId: undefined,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2_600);
    expect(patchedStatuses()).toEqual([]);
    expect(vi.mocked(deleteMessage)).not.toHaveBeenCalled();

    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'native own idle', status: 'idle', turnId: undefined, directSubmitId: episodeId,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(patchedStatuses()).toEqual(['idle']);
    killWorker(ds);
  });

  it('real worker sampler keeps old S idle from consuming the native episode', async () => {
    const S = SILENT_HOST;
    const episodeId = 'native-wake:real-sampler-episode';
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    await flushMicrotasks();
    sessionReplyMock.mockClear();
    vi.mocked(updateMessage).mockClear();
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true, episodePropagation: true, directSubmitId: episodeId,
    });

    let runtimeStatus = 'working';
    let screen = 'native working';
    const frames: any[] = [];
    const scope: Record<string, any> = {
      activeNativeWakeEpisodeId: episodeId,
      isPromptReady: false,
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
      renderCols: 80, renderRows: 24, TerminalRenderer: class {
        snapshot() { return { content: screen, changed: true }; }
        rawSnapshot() { return screen; }
      },
      PromptSuggestionPublisher: class { observe() {} take() { return undefined; } },
      backend: {}, cliSpawnGeneration: 1, cliLifetimeNonce: 1,
      awaitingFirstPrompt: false, observedPaneGridRevision: 0,
      lastPtyActivityAtMs: 0, lastAnalyzerSnapshot: '',
      shouldCaptureScreen: () => true, isScreenSelfDriven: () => false,
      snapshotToText: async () => null,
      snapshotWithLatestRuntimeStatus: async (read: () => Promise<unknown>) => ({ snapshot: await read(), status: runtimeStatus }),
      projectedRuntimeScreenStatus: () => runtimeStatus,
      classifyUsageLimitWithNativeEvidence: (_content: string, status: string) => ({ status }),
      classifyScreenUsageLimit: (_content: string, status: string) => ({ status }),
      lastInitConfig: { cliId: 'claude-code' }, cliAdapter: {},
      traexQuestionBridgeActive: () => false, observeTraexAutoModelCapacity() {}, publishNativeReasoningFooter() {},
      settleBackgroundTasksFromSiblings() {}, refreshBackgroundWait() {}, startupInputHeld: () => false,
      backgroundWaitTasks: 0, backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}),
      modelRequestClock: { lastServedAt: () => 0, lastActivityAt: () => 0, boundClaudeSessionId: () => undefined },
      awaySummaryFocus: { isActive: false, noteSuggestion() {} },
      foldedTypeAheadTurn: undefined, turnTerminalEmitted: false, promptSuggestionReportTurn: () => undefined,
      webTerminalInputGeneration: 0, webTerminalSubmitGeneration: 0,
      workerSessionEventScope: undefined, screenUpdateTimer: undefined, SCREEN_UPDATE_INTERVAL_MS: 100,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      send: (message: any) => { frames.push(message); (ds.worker as any).emit('message', message); },
      log() {},
    };
    try {
      loadWorkerFunction<() => void>('startScreenUpdates', scope)();
      const publish = loadWorkerFunction('publishScreenStatus', scope);
      publish('working', {
        force: true, clearTurnId: true, directSubmit: true,
        directSubmitId: episodeId, nativeWake: true, at: Date.now(),
      });
      await flushMicrotasks();
      expect(sessionReplyMock).toHaveBeenCalledTimes(1);
      vi.mocked(updateMessage).mockClear();

      runtimeStatus = 'idle'; screen = 'old S late idle'; scope.isPromptReady = false;
      await vi.advanceTimersByTimeAsync(100); await flushMicrotasks();
      expect(frames.at(-1)).toMatchObject({ status: 'idle', content: 'old S late idle' });
      expect(frames.at(-1).directSubmitId).toBeUndefined();
      expect(patchedStatuses()).toEqual([]);
      expect(scope.activeNativeWakeEpisodeId).toBe(episodeId);

      runtimeStatus = 'working'; screen = 'native still working'; scope.isPromptReady = false;
      await vi.advanceTimersByTimeAsync(100); await flushMicrotasks();
      expect(frames.at(-1)).toMatchObject({ status: 'working', directSubmitId: episodeId });

      runtimeStatus = 'idle'; screen = 'native own idle'; scope.isPromptReady = true;
      await vi.advanceTimersByTimeAsync(100); await flushMicrotasks();
      expect(frames.at(-1)).toMatchObject({ status: 'idle', directSubmitId: episodeId });
      expect(scope.activeNativeWakeEpisodeId).toBeUndefined();
      expect(patchedStatuses()).toContain('idle');
    } finally {
      if (scope.screenUpdateTimer) clearInterval(scope.screenUpdateTimer);
      killWorker(ds);
    }
  });

  it('rejects delayed old-S ready before the native-owned closing reaches the daemon', async () => {
    const S = SILENT_HOST;
    const episodeId = 'native-wake:delayed-old-ready';
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true,
      episodePropagation: true, directSubmitId: episodeId,
    });
    const caller = { requestUserOpenId: 'owner', requestLarkAppId: APP, senderType: 'user' as const };
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: S, caller });
    authority.markStarted({ turnId: S, caller });
    const scope: Record<string, any> = {
      activeNativeWakeEpisodeId: episodeId,
      activeNativeWakeReadinessRevision: 7,
      promptReadinessRevision: 7,
      isPromptReady: false, isFlushing: false,
      durableTurnInFlight: false, preserveActiveTurnAuthorityForReady: false,
      lastInitConfig: { cliId: 'claude-code' }, effectiveBackendType: 'tmux',
      activeTurnAuthority: authority, releaseActiveTurnAuthority: () => authority.clear(),
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
      pendingMessages: [], pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null, pendingInjections: [],
      queuedTurnAdvanceConsumedForPrompt: undefined, queuedTypeAheadTurns: [], promptReadyEdges: 0,
      ptyOutputGeneration: { snapshot: () => 1 }, decideQueuedReadyTransition,
      inflightInputs: { onTurnComplete() {}, takeStartedCarryOver: () => [] },
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
      structuredBridgeIs: (id: string) => id === 'claude-code',
      spawnArgvInitialPromptBusy: false, spawnArgvNeedsWorkingSeed: false,
      renderer: { snapshot: () => ({ content: 'native own closing' }) },
      idleDetector: { isStartupPending: () => false, adoptPromptReady() {}, reset() {} },
      freshnessInputQueue: { onPromptReady() {} },
      isCodexAppCliId: () => false, hasStructuredLifecycleBlock: () => false,
      releaseInterruptedStructuredBridgeOnFirstPrompt() {}, bridgeQueue: { cliQueueDrained() {} },
      currentCodexObservedPid() {}, currentInputDeliveryQuarantine: () => false,
      holdForNativeSessionFork: () => false, probeStartupBlocker: () => false,
      readyGate: { shouldHold: () => false },
      publishScreenStatus() {}, classifyScreenUsageLimit: (_content: string, status: string) => ({ status }),
      classifyUsageLimitWithNativeEvidence: () => ({ status: 'idle' }),
      projectedRuntimeScreenStatus: () => 'idle', backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}),
      modelRequestClock: { lastServedAt: () => 0, lastActivityAt: () => 0, boundClaudeSessionId: () => undefined },
      flushPending() {}, log() {}, awaitingFirstPrompt: false, cliSpawnGeneration: 1,
      traexFirstPromptViewportRejects: () => false, currentPostTerminalInputFence: () => false,
      spawnArgvTurnStartGateHolds: () => false, syncQueuedTurnsFromMarkerDisk: () => false,
      shouldFlushInjectionsFirst: () => false,
      stopStructuredStartGraceRecheck() {}, stopBusyPatternIdleProbe() {}, judgeClaudeBridgeTurn() {},
      settleSessionRenameOnPrompt() {}, releaseRawInputRestartGate() {}, maybeEmitWorkflowTranscriptOutput() {},
      refreshBackgroundWait() {}, settleRestartAttemptOnReady() {}, advanceQueuedTypeAheadTurn() {},
      send: (message: any) => { (ds.worker as any).emit('message', message); },
    };
    try {
      loadWorkerFunction('publishScreenStatus', scope)('working', {
        force: true, clearTurnId: true, directSubmit: true,
        directSubmitId: episodeId, nativeWake: true, at: Date.now(),
      });
      await flushMicrotasks();
      expect(sessionReplyMock).toHaveBeenCalledTimes(1);
      vi.mocked(updateMessage).mockClear();
      const ready = loadWorkerFunction('markPromptReady', scope);

      ready('screen');
      await flushMicrotasks();
      expect(scope.isPromptReady).toBe(false);
      expect(scope.activeNativeWakeEpisodeId).toBe(episodeId);
      expect(patchedStatuses()).toEqual([]);

      ready('screen', { nativeWakeReadyEvidence: { episodeId, revision: 7 } });
      await flushMicrotasks();
      expect(scope.isPromptReady).toBe(true);
      expect(scope.activeNativeWakeEpisodeId).toBeUndefined();
      expect(patchedStatuses()).toEqual(['idle']);
    } finally {
      killWorker(ds);
    }
  });

  it('keeps the restart recovery fence and posts no card for a pre-ready native wake', async () => {
    const S = SILENT_HOST;
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'idle', suppressRecoveryCard: true,
    });
    armSilentScheduledTurn(ds, S);
    sessionReplyMock.mockClear();
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true, directSubmitId: 'native-wake:recovery-1',
    });
    await flushMicrotasks();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wake working', status: 'working', turnId: undefined,
      directSubmitId: 'native-wake:recovery-1',
    });
    await flushMicrotasks();
    (ds.worker as any).emit('message', {
      type: 'screen_update', content: 'wake idle', status: 'idle', turnId: undefined,
      directSubmitId: 'native-wake:recovery-1',
    });
    await flushMicrotasks();
    expect(ds.suppressRecoveryCard).toBe(true);
    expect(sessionReplyMock).not.toHaveBeenCalled();
    killWorker(ds);
  });
});

describe('legacy native worker without frame-episode propagation', () => {
  it('seq fallback lets the wake plain closing idle PATCH the card idle', async () => {
    const S = SILENT_HOST;
    const ds = setupDs({
      streamCardId: undefined, streamCardPending: false,
      currentTurnId: S, lastScreenStatus: 'working',
    });
    armSilentScheduledTurn(ds, S);
    (ds.worker as any).emit('message', { type: 'turn_terminal', sessionId: SESSION, turnId: S, status: 'completed' });
    await flushMicrotasks();
    sessionReplyMock.mockClear();
    vi.mocked(updateMessage).mockClear();
    // Legacy worker: started carries the id but NO episodePropagation marker.
    (ds.worker as any).emit('message', {
      type: 'direct_submit_started', at: Date.now(), nativeWake: true,
      directSubmitId: 'native-wake:legacy-shape',
    });
    await flushMicrotasks();
    // Later sampler frames carry no id (old worker shape).
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'wake working', status: 'working', turnId: undefined });
    await flushMicrotasks();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    ds.streamCardId = CARD;
    vi.mocked(updateMessage).mockClear();
    (ds.worker as any).emit('message', { type: 'screen_update', content: 'wake idle', status: 'idle', turnId: undefined });
    await vi.advanceTimersByTimeAsync(2_600);
    await flushMicrotasks();
    expect(patchedStatuses()).toContain('idle');
    killWorker(ds);
  });
});
