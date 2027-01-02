/**
 * Daemon side of 「主回合已结束 · 后台子任务运行中（N）」: the worker reports the
 * count on screen_update, and the live card must follow it even when the status
 * underneath does not change (the PATCH path otherwise only fires on a status
 * edge). Everything else keyed on status stays untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { t } from '../src/i18n/index.js';
import { getCliDisplayName } from '../src/im/lark/card-builder.js';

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
  usageRefreshShouldRun, syncUsageRefreshTimer, USAGE_REFRESH_INTERVAL_MS, sendWorkerInput, retireWorkerProcessOnly,
  refreshStreamingCardUsage, buildStreamingCardJson, refreshElapsedCards,
  getDaemonStreamingCardUsageSnapshot,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { clearMemoryWaiting, recordMemoryWaiting, sessionWaiting } from '../src/core/session-waiting.js';
import {
  armStartingCardHealth,
  startingCardHealthStalledStatus,
} from '../src/core/starting-card-health.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { mergeDashboardConfig } from '../src/global-config.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_sessionReply as sessionReply } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { drainTraexRollout } from '../src/services/traex-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { armSilentScheduledTurn, noteNonSilentTurnActivity, retireSilentNextStep } from '../src/core/silent-schedule-turns.js';
import { currentNextStepTurnId, noteReplyCardTurnOwner } from '../src/core/reply-card-turn-ownership.js';
import {
  isTurnBlocked, noteExplicitTaskReceipt, noteFinalOutputReceipt, noteHumanTurnBlockResolved,
  noteTurnBlockedAndSettle, recordTurnOutcome, recoverTurnDeliveryBlocksFromMarkers,
} from '../src/core/turn-outcome.js';
import { markSessionActivity } from '../src/core/session-activity.js';
import { normalizeExecutionActivity } from '../src/core/execution-activity.js';
import { sessionLastActivityAt } from '../src/dashboard/web/sessions.js';
import { isOffBoardIdle } from '../src/dashboard/web/kanban-model.js';

const APP = 'cli_background_wait_card';
const oldDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();
let home: string;
let ds: DaemonSession;
let worker: EventEmitter & { killed: boolean };

beforeEach(() => {
  vi.clearAllMocks(); __testOnly_resetLarkGate();
  vi.stubEnv('BOTMUX_LARK_QPS', '100000');
  vi.stubEnv('BOTMUX_LARK_GATE_RETRY_BASE_MS', '1');
  home = mkdtempSync(join(tmpdir(), 'background-wait-card-'));
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
  mergeDashboardConfig({ modelQueueNotify: true });
  const data = join(home, 'data'); mkdirSync(data, { mode: 0o700 });
  config.session.dataDir = data;
  activeSessions.clear(); setActiveSessionsRegistry(activeSessions);
  registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy' });
  ds = { larkAppId: APP, chatId: 'oc_bg', scope: 'chat', chatType: 'group',
    currentReplyTarget: { turnId: 'om_turn', rootMessageId: 'om_root' },
    session: { sessionId: 'sid_bg', larkAppId: APP, chatId: 'oc_bg', scope: 'chat',
      rootMessageId: 'om_root', cliId: 'claude-code', status: 'active', title: 'bg', workingDir: data },
  } as unknown as DaemonSession;
  sessionStore.init(APP);
  const stored = sessionStore.createSession('oc_bg', 'om_root', 'bg', 'group', 'chat');
  ds.session = { ...stored, ...ds.session, sessionId: stored.sessionId };
  sessionStore.updateSession(ds.session);
  activeSessions.set(activeSessionKey(ds), ds);
  mocks.request.mockReset().mockResolvedValue({ code: 0, data: { items: [] } });
  mocks.patch.mockReset().mockResolvedValue({ code: 0 });
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => data, getActiveCount: () => 1, closeSession: vi.fn() });
  // A live card for the current turn, so updates take the PATCH path.
  worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 12345,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  ds.worker = worker as any;
  ds.workerReady = true;
  ds.workerGeneration = 1;
  ds.session.workerGeneration = 1;
  ds.displayMode = 'hidden';
  ds.lastScreenStatus = 'working';
  ds.streamCardId = 'om_card';
  ds.streamCardNonce = 'nonce';
  setupWorkerHandlers(ds, worker as any);
});
afterEach(() => {
  activeSessions.clear(); setActiveSessionsRegistry(originalRegistry);
  ds.session.status = 'closed';
  sessionStore.init(APP, { owner: false });
  config.session.dataDir = oldDataDir;
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs(); __testOnly_resetLarkGate();
});

async function screenUpdate(status: 'working' | 'idle' | 'limited', backgroundTasks?: number, extra: Record<string, unknown> = {}): Promise<void> {
  await worker.listeners('message')[0]({
    type: 'screen_update', content: 'screen', status, turnId: 'om_turn',
    ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
    ...extra,
  });
  await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
}

function patchedHeaders(): string[] {
  return mocks.patch.mock.calls.map(([request]) => JSON.parse(request.data.content).header.title.content as string);
}

describe('More Actions on a live streaming card', () => {
  const owner = 'ou_panel_owner';
  function morePanel(card: string) {
    return JSON.parse(card).elements.find((entry: any) => entry.tag === 'collapsible_panel');
  }
  function pinValue(panel: any) {
    // The pin button lives in its own full-width column_set row.
    const findPinValue = (node: any): Record<string, string> | undefined => {
      if (!node || typeof node !== 'object') return undefined;
      if (node.value?.action === 'pin_more_actions') return node.value;
      for (const child of Object.values(node)) {
        const found = Array.isArray(child)
          ? child.map(findPinValue).find(Boolean)
          : findPinValue(child);
        if (found) return found;
      }
      return undefined;
    };
    return findPinValue(panel);
  }
  function click(value: Record<string, string>, user = owner, cardId = 'om_card') {
    return handleCardAction({ action: { value }, operator: { open_id: user },
      context: { open_message_id: cardId } }, { activeSessions, sessionReply, lastRepoScan: new Map() }, APP);
  }
  beforeEach(() => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'disabled');
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      replyCardMode: 'legacy', allowedUsers: [owner] });
  });

  it('pins the native panel across screen PATCHes and clears it on an explicit unpin', async () => {
    const initial = morePanel(buildStreamingCardJson(ds));
    expect(initial.expanded).toBe(false);
    const pin = pinValue(initial);
    expect(pin?.desired).toBe('open');
    await click(pin);
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).toBe(true);
    expect(morePanel(mocks.patch.mock.calls.at(-1)![0].data.content).expanded).toBe(true);
    const previousPatches = mocks.patch.mock.calls.length;
    await screenUpdate('idle');
    expect(mocks.patch.mock.calls.length).toBeGreaterThan(previousPatches);
    const refreshed = morePanel(mocks.patch.mock.calls.at(-1)![0].data.content);
    expect(refreshed.expanded).toBe(true);
    await click(pinValue(refreshed));
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    expect(morePanel(mocks.patch.mock.calls.at(-1)![0].data.content).expanded).toBe(false);
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).not.toBe(true);
  });

  it('does not pin in memory after a failed store write and can persist the same click on retry', async () => {
    const pin = pinValue(morePanel(buildStreamingCardJson(ds)));
    const dataDir = config.session.dataDir;
    // A non-owner reader cannot bootstrap a missing database. This fails
    // before updateSession can restore the cached row from durable storage.
    try {
      config.session.dataDir = join(home, 'unavailable');
      sessionStore.init(APP, { owner: false });
      const result = await click(pin);
      expect(result?.toast?.type).toBe('warning');
      expect(morePanel(buildStreamingCardJson(ds)).expanded).toBe(false);
      expect(mocks.patch).not.toHaveBeenCalled();
    } finally {
      config.session.dataDir = dataDir;
      sessionStore.init(APP);
    }
    await click(pin);
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    sessionStore.init(APP, { owner: false });
    const restored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    expect(morePanel(buildStreamingCardJson({ ...ds, session: restored })).expanded).toBe(true);
  });

  it('delivers the later unpin after an earlier PATCH still in flight', async () => {
    const slow = Promise.withResolvers<{ code: number }>();
    mocks.patch.mockImplementationOnce(() => slow.promise);
    try {
      const pin = pinValue(morePanel(buildStreamingCardJson(ds)));
      await click(pin);
      await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
      const pinned = morePanel(mocks.patch.mock.calls[0][0].data.content);
      expect(pinned.expanded).toBe(true);
      await click(pinValue(pinned));
      expect(mocks.patch).toHaveBeenCalledOnce();
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).toBe(false);
    } finally {
      slow.resolve({ code: 0 });
    }
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));
    expect(mocks.patch.mock.calls.map(([req]) => morePanel(req.data.content).expanded)).toEqual([true, false]);
  });

  it('keeps the native panel readable without accepting a pin from a viewer or a stale card', async () => {
    const panel = morePanel(buildStreamingCardJson(ds));
    expect(panel.header.title.content).toBeTruthy();
    const pin = pinValue(panel);
    expect(pin?.desired).toBe('open');
    await click(pin, 'ou_viewer');
    await click(pin, owner, 'om_frozen');
    await click({ ...pin, card_nonce: 'old' });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).not.toBe(true);
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    expect(pinValue(morePanel(buildStreamingCardJson(ds)))).toBeUndefined();
    await click(pin);
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('omits the pin button when a refresh rebuilds a clicked historical card but keeps it on the live card', async () => {
    // Kimi R2 P2 shape: the click context is an old message id while the button
    // value carries the current nonce. The card returned/migrated to om_old must
    // not render a pin control whose callback the pin branch rejects on the
    // message-identity guard. The value carries the same actionBase identity a
    // real refresh button has (the handler resolves ds via value.session_id).
    const refreshValue: Record<string, string> = {
      action: 'refresh_screenshot',
      root_id: 'om_root',
      session_id: ds.session.sessionId,
      cli_id: 'claude-code',
      stream_card_version: '1',
      card_nonce: 'nonce',
    };

    // Positive control: the same refresh on the current live card keeps the
    // pin entry (unpinned → desired open, panel collapsed by default).
    const liveRefresh = await click(refreshValue, owner, 'om_card');
    const livePanel = morePanel(JSON.stringify(liveRefresh));
    expect(pinValue(livePanel)?.desired).toBe('open');
    expect(livePanel.expanded).toBe(false);

    // Negative: historical message rebuild drops the pin button entirely and
    // keeps the panel collapsed.
    const oldRefresh = await click(refreshValue, owner, 'om_old');
    const oldPanel = morePanel(JSON.stringify(oldRefresh));
    expect(pinValue(oldPanel)).toBeUndefined();
    expect(oldPanel.expanded).toBe(false);

    // A forged pin click replayed onto the old message is still rejected and
    // never persists the shared state.
    const livePin = pinValue(morePanel(buildStreamingCardJson(ds)))!;
    const forged = await click(livePin, owner, 'om_old');
    expect(forged?.toast?.type).toBe('warning');
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).not.toBe(true);

    // Once pinned, the boundary is unchanged: the old-card rebuild stays
    // collapsed with no unpin entry; the live-card rebuild shows the unpin
    // entry and expanded state.
    await click(livePin);
    await vi.waitFor(() => expect(ds.cardPatchInFlight).toBe(false));

    const oldPinned = await click(refreshValue, owner, 'om_old');
    const oldPinnedPanel = morePanel(JSON.stringify(oldPinned));
    expect(pinValue(oldPinnedPanel)).toBeUndefined();
    expect(oldPinnedPanel.expanded).toBe(false);

    const livePinned = await click(refreshValue, owner, 'om_card');
    const livePinnedPanel = morePanel(JSON.stringify(livePinned));
    expect(pinValue(livePinnedPanel)?.desired).toBe('closed');
    expect(livePinnedPanel.expanded).toBe(true);
  });

  it('omits the pin button on parked or pending live cards so the rendered entry matches the write guard', async () => {
    // Kimi R3 (review 6205179416): the predicate must exclude the same
    // parked/pending transition states the pin write branch rejects, otherwise
    // a refresh rebuild on the current message renders a dead pin button.
    const refreshValue: Record<string, string> = {
      action: 'refresh_screenshot',
      root_id: 'om_root',
      session_id: ds.session.sessionId,
      cli_id: 'claude-code',
      stream_card_version: '1',
      card_nonce: 'nonce',
    };
    const livePin = pinValue(morePanel(buildStreamingCardJson(ds)))!;

    // Parked: the current nonce is parked onto the same live message id.
    ds.parkedStreamCardNonce = ds.streamCardNonce;
    const parkedCard = await click(refreshValue, owner, 'om_card');
    const parkedPanel = morePanel(JSON.stringify(parkedCard));
    expect(pinValue(parkedPanel)).toBeUndefined();
    expect(parkedPanel.expanded).toBe(false);
    // The pin write guard still rejects the click and never persists.
    const parkedClick = await click(livePin, owner, 'om_card');
    expect(parkedClick?.toast?.type).toBe('warning');
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).not.toBe(true);

    // Pending: a new card is in flight.
    ds.parkedStreamCardNonce = undefined;
    ds.streamCardPending = true;
    const pendingCard = await click(refreshValue, owner, 'om_card');
    const pendingPanel = morePanel(JSON.stringify(pendingCard));
    expect(pinValue(pendingPanel)).toBeUndefined();
    expect(pendingPanel.expanded).toBe(false);
    const pendingClick = await click(livePin, owner, 'om_card');
    expect(pendingClick?.toast?.type).toBe('warning');
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.streamMoreActionsPinned).not.toBe(true);

    // Positive control: back on a stable live card the refresh keeps the entry.
    ds.streamCardPending = false;
    const stableCard = await click(refreshValue, owner, 'om_card');
    expect(pinValue(morePanel(JSON.stringify(stableCard)))?.desired).toBe('open');
  });
});

function patchedWaitingContent(): string | undefined {
  const card = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
  return card.elements.find((element: any) => element.element_id === 'botmux_stream_waiting')?.content;
}

async function withActivityClock(run: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try { await run(); } finally {
    if (ds.usageRefreshTimer) clearInterval(ds.usageRefreshTimer);
    ds.usageRefreshTimer = undefined;
    vi.useRealTimers();
  }
}

async function beginActivity(cliId: 'traex' | 'codex-app' | 'codex' | 'antigravity' | 'claude-code', usageDisplay: 'streaming' | 'footer' | 'off'): Promise<void> {
  registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId, replyCardMode: 'legacy', usageDisplay });
  ds.session.cliId = cliId;
  ds.currentTurnId = 'om_turn';
  const input = { turnId: 'om_turn', dispatchAttempt: 1 };
  await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, ...input });
  await worker.listeners('message')[0]({ type: 'turn_execution_started', ...input, startedAtMs: Date.now() - 1000 });
}

async function activityScreen(content: string): Promise<void> {
  await worker.listeners('message')[0]({
    type: 'screen_update', content, status: 'working', turnId: 'om_turn', dispatchAttempt: 1,
  });
  await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
}

describe('activity-triggered refresh boundaries', () => {
  it.each([
    ['antigravity', 'group'], ['antigravity', 'p2p'], ['claude-code', 'group'], ['codex', 'p2p'],
  ] as const)('refreshes an existing %s %s card only for live verified work', async (cliId, chatType) => {
    await withActivityClock(async () => {
      ds.chatType = chatType;
      expect(refreshElapsedCards(activeSessions)).toBe(0);
      await beginActivity(cliId, 'off');
      const sweep = () => refreshElapsedCards(activeSessions);
      vi.setSystemTime(Date.now() + 28_000);
      expect(sweep()).toBe(0);
      vi.setSystemTime(Date.now() + 1_000);
      const firstPatchAt = Date.now();
      expect(sweep()).toBe(1);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const card = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
      const line = card.elements.find((element: any) => element.element_id === 'botmux_stream_activity').content;
      expect(line).toContain(t('card.status.worker_alive', undefined, 'zh'));
      expect(line).toContain(cliId === 'codex' || cliId === 'claude-code' ? '已运行 30 秒' : t('card.status.activity_elapsed', { seconds: 30 }, 'zh'));
      expect(streamCardLabel(ds)).not.toHaveProperty('progressAgeSeconds');
      vi.setSystemTime(firstPatchAt + 29_999);
      expect(sweep()).toBe(0);
      vi.setSystemTime(firstPatchAt + 30_000);
      expect(sweep()).toBe(1);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      vi.setSystemTime(Date.now() + 30_000);
      worker.killed = true;
      expect(sweep()).toBe(0);
      worker.killed = false;
      for (const status of ['idle', 'stalled'] as const) {
        ds.lastScreenStatus = status;
        expect(sweep()).toBe(0);
      }
      ds.lastScreenStatus = 'working';
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId, noCardChats: [ds.chatId] });
      expect(sweep()).toBe(0);
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId });
      await worker.listeners('message')[0]({ type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn', dispatchAttempt: 1, status: 'completed' });
      expect(sweep()).toBe(0);
    });
  });

  it('uses the scheduled usage paint for active cards and skips a suppressed turn', async () => {
    await withActivityClock(async () => {
      await beginActivity('codex', 'streaming');
      await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'model_output' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      mocks.patch.mockClear();
      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS * 3);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const content = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
      const line = content.elements.find((element: any) => element.element_id === 'botmux_stream_activity').content;
      expect(line).toContain('36 秒前有进展');
      expect(refreshElapsedCards(activeSessions)).toBe(0);

      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'codex', usageDisplay: 'off' });
      ds.lastScreenStatusFromSuppressedFrame = true;
      expect(refreshElapsedCards(activeSessions)).toBe(0);
      expect(streamCardLabel(ds)).toBeUndefined();
    });
  });

  it('reads queue notification live while keeping the shared queue observation', async () => {
    await beginActivity('traex', 'streaming');
    ds.lastScreenContent = '◆ Queued for capacity (3s • esc to interrupt)';
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'model_queue' });
    mergeDashboardConfig({ modelQueueNotify: false });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    expect(composeRowFromActive(ds, { includeTokenUsage: false }).executionActivity).toMatchObject({ phase: 'model_queue' });
    mergeDashboardConfig({ modelQueueNotify: true });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'model_queue' });
  });

  it('repaints a queue label enabled mid-queue through the periodic refresh', async () => {
    await withActivityClock(async () => {
      await beginActivity('traex', 'off');
      mergeDashboardConfig({ modelQueueNotify: false });
      await activityScreen('◆ Queued for capacity (3s • esc to interrupt)');
      expect(mocks.patch).not.toHaveBeenCalled();

      mergeDashboardConfig({ modelQueueNotify: true });
      await activityScreen('⠋ Queued for capacity (4s • esc to interrupt)');
      // Config-only changes need no immediate PATCH, but must have a refresh
      // timer even when this working card did not have one before the frame.
      expect(mocks.patch).not.toHaveBeenCalled();
      expect(ds.usageRefreshTimer).toBeDefined();

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(patchedHeaders()[0]).toContain(t('card.status.model_queue', undefined, 'zh'));
    });
  });

  it('restores the working header through the periodic refresh when queue notification is disabled', async () => {
    await withActivityClock(async () => {
      await beginActivity('traex', 'off');
      await activityScreen('◆ Queued for capacity (3s • esc to interrupt)');
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(patchedHeaders()[0]).toContain(t('card.status.model_queue', undefined, 'zh'));
      expect(ds.usageRefreshTimer).toBeDefined();

      mergeDashboardConfig({ modelQueueNotify: false });
      await activityScreen('⠋ Queued for capacity (4s • esc to interrupt)');
      expect(mocks.patch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(2);
      expect(patchedHeaders()[1]).toContain(t('card.status.working', undefined, 'zh'));
    });
  });

  it('binds initial topic activity to the exact root before a follow-up assigns currentTurnId', async () => {
    await beginActivity('traex', 'streaming');
    ds.currentTurnId = undefined; ds.currentReplyTarget = undefined; ds.session.rootMessageId = 'om_turn';
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    ds.lastScreenContent = '◆ Queued for capacity (3s • esc to interrupt)';
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'model_queue' });
    ds.currentTurnId = 'om_successor';
    expect(streamCardLabel(ds)).toBeUndefined();
  });

  it('uses the exact initial reply turn and still requires execution evidence', async () => {
    await beginActivity('traex', 'streaming'); ds.currentTurnId = undefined;
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    ds.currentReplyTarget = { turnId: 'om_successor', rootMessageId: 'om_root' };
    expect(streamCardLabel(ds)).toBeUndefined();
    ds.currentReplyTarget = { turnId: 'om_turn', rootMessageId: 'om_root' };
    ds.replyExecutionStarts = undefined;
    expect(streamCardLabel(ds)).toBeUndefined();
  });

  it.each(['streaming', 'footer', 'off'] as const)('PATCHes capacity entry and exit immediately with usage %s', async usageDisplay => {
    await withActivityClock(async () => {
      await beginActivity('traex', usageDisplay);
      const screen = async (content: string) => {
        await worker.listeners('message')[0]({ type: 'screen_update', content, status: 'working', turnId: 'om_turn', dispatchAttempt: 1 });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      };
      await screen('◆ Queued for capacity (3s • esc to interrupt)');
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(streamCardLabel(ds)).toMatchObject({ activity: 'model_queue' });
      const queuedHeader = patchedHeaders()[0];
      await screen('⠋ Queued for capacity (4s • esc to interrupt)');
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      await screen('✧ Thinking… (5s • esc to interrupt)');
      expect(mocks.patch).toHaveBeenCalledTimes(2);
      expect(patchedHeaders()[1]).not.toEqual(queuedHeader);
      expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    });
  });

  it.each([
    ['codex-app', 'streaming', 1], ['antigravity', 'streaming', 1],
    ['codex', 'streaming', 1], ['codex', 'footer', 1], ['codex', 'off', 1],
    ['traex', 'streaming', 1], ['traex', 'footer', 1], ['traex', 'off', 1],
  ] as const)('%s with usage %s adds %s stage-change PATCH', async (cliId, usageDisplay, patches) => {
    await withActivityClock(async () => {
      await beginActivity(cliId, usageDisplay);
      await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(patches);
      const waitingCard = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
      expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool', waiting: { reason: 'tool' } });
      const rows = (card: typeof waitingCard) => card.elements.map((e: { element_id?: string }) => e.element_id);
      expect(rows(waitingCard)).toContain('botmux_stream_activity');
      expect(rows(waitingCard)).not.toContain('botmux_stream_waiting');
      await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_returned' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const resumed = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
      expect(resumed.header.title.content).not.toEqual(waitingCard.header.title.content);
      expect(rows(resumed)).toEqual(rows(waitingCard));
      // The shared 12s timer now also publishes Dashboard SSE. Non-streaming
      // card modes suppress only the extra Feishu PATCH, not live row usage.
      if (cliId === 'codex' && usageDisplay !== 'streaming') expect(ds.usageRefreshTimer).toBeDefined();
    });
  });

  it('advances host_memory without a worker or native usage and clears on recovery', async () => {
    await withActivityClock(async () => {
      ds.currentTurnId = 'om_turn';
      ds.worker = undefined;
      ds.workerReady = false;
      ds.lastScreenStatus = 'idle';
      recordMemoryWaiting(ds, 'om_turn', Date.now());
      syncUsageRefreshTimer(ds);
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(ds.usageRefreshTimer).toBeDefined();
      // First observation lands on elapsedSeconds === 0: the card shows the
      // hint only, never the "已等待 0 秒 ·" prefix.
      const firstWaitingLine = patchedWaitingContent()!;
      expect(firstWaitingLine).toContain(t('card.wait.hint.host_memory', undefined, 'zh'));
      expect(firstWaitingLine).not.toContain(t('card.wait.elapsed', { seconds: 0 }, 'zh'));
      expect(firstWaitingLine).not.toContain('已等待');

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
      expect(patchedWaitingContent()).toContain(t('card.wait.elapsed', { seconds: 12 }, 'zh'));

      clearMemoryWaiting(ds);
      syncUsageRefreshTimer(ds);
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(ds.usageRefreshTimer).toBeUndefined();
      expect(patchedWaitingContent()).toBeUndefined();

      ds.streamCardId = undefined;
      recordMemoryWaiting(ds, 'om_turn', Date.now());
      syncUsageRefreshTimer(ds);
      expect(ds.usageRefreshTimer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      expect(mocks.patch).toHaveBeenCalledTimes(3);
    });
  });

  it('advances model_limit while limited without enabling native usage reads', async () => {
    await withActivityClock(async () => {
      ds.currentTurnId = 'om_turn';
      ds.lastScreenStatus = 'limited';
      ds.usageLimit = { limited: true, kind: 'rate', retryAtMs: Date.now() + 60_000,
        retryLabel: 'later', retryReady: false };
      syncUsageRefreshTimer(ds);
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(ds.usageRefreshTimer).toBeDefined();

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
      expect(patchedWaitingContent()).toContain(t('card.wait.elapsed', { seconds: 12 }, 'zh'));
    });
  });

  it('advances cli_start before the worker is ready', async () => {
    await withActivityClock(async () => {
      ds.currentTurnId = 'om_turn';
      ds.lastScreenStatus = 'starting';
      ds.workerReady = false;
      ds.cliReady = false;
      syncUsageRefreshTimer(ds);
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(ds.usageRefreshTimer).toBeDefined();

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
      expect(patchedWaitingContent()).toContain(t('card.wait.elapsed', { seconds: 12 }, 'zh'));
    });
  });

  it('keeps projecting the running turn progress on a previous_turn waiting card', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy', taskProgressInCard: true });
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      const receive = worker.listeners('message')[0];
      await receive({ type: 'turn_execution_started', turnId: 'om_turn', dispatchAttempt: 1, startedAtMs: Date.now() - 5_000 });
      await receive({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started',
        toolActivity: 'test', tools: [{ id: 't1', state: 'started', activity: 'test', detail: 'a.test.ts' }] });
      await receive({ type: 'thinking_update', turnId: 'om_turn', dispatchAttempt: 1, entries: [], heading: 'Running tests',
        liveActivity: {
          current: { id: 't1', activity: 'test', detail: 'a.test.ts', state: 'running' },
          recent: [{ id: 't0', activity: 'edit', detail: 'worker-pool.ts', state: 'done' }],
          counts: { edit: 1, test: 1 }, thoughts: 2,
        } });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const patched = () => JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
      const card = patched();
      expect(card.header.title.content).toContain(t('card.wait.dispatch.pending', undefined, 'zh'));
      expect(card.elements.find((e: any) => e.element_id === 'botmux_stream_waiting')?.content)
        .toContain(t('card.wait.hint.dispatch.pending', { cliName: getCliDisplayName('claude-code') }, 'zh'));
      expect(card.elements.find((e: any) => e.element_id === 'botmux_stream_plan_activity')?.columns?.[1]?.elements?.[0]?.text?.content)
        .toBe('运行测试 · a.test.ts');
      const body = JSON.stringify(card.elements);
      expect(body).toContain('✓ 修改代码 · worker-pool.ts');
      expect(body).toContain('已完成 4 步');

      // Model narration from the running turn also keeps flowing to the card.
      await receive({ type: 'codex_commentary', turnId: 'om_turn', dispatchAttempt: 1, text: '正在核对实现' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(JSON.stringify(patched().elements)).toContain('正在核对实现');

      // Once the running turn stops working, the card returns to wait-only.
      ds.lastScreenStatus = 'idle';
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const settled = patched();
      expect(settled.elements.find((e: any) => e.element_id === 'botmux_stream_plan_activity')).toBeUndefined();
      expect(JSON.stringify(settled.elements)).not.toContain('已完成 4 步');
    });
  });

  it.each(['group-join', 'silent', 'managed', 'suppressed-frame-only'] as const)(
    'does not project a %s predecessor onto a public waiting card', async kind => {
      await withActivityClock(async () => {
        registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy', taskProgressInCard: true });
        ds.currentTurnId = 'om_next';
        ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
        ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
          mode: 'waiting-exact-turn', turnId: 'om_next' };
        const receive = worker.listeners('message')[0];
        await receive({ type: 'turn_execution_started', turnId: 'om_turn', dispatchAttempt: 1, startedAtMs: Date.now() - 5_000 });
        await receive({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started',
          toolActivity: 'test', tools: [{ id: 'suppressed-tool', state: 'started', activity: 'test', detail: 'silent.test.ts' }] });
        if (kind === 'group-join') ds.groupJoinStatusCard = { turnId: 'om_turn' } as any;
        else if (kind === 'silent') armSilentScheduledTurn(ds, 'om_turn');
        else if (kind === 'managed') ds.session.dutyPrivateTranscript = true;
        ds.lastScreenStatusFromSuppressedFrame = true;
        const usage = getDaemonStreamingCardUsageSnapshot(ds, 'claude-code');
        expect(usage.toolActivity).toBeUndefined();
        expect(usage.toolDetail).toBeUndefined();
        expect(usage.toolActivityId).toBeUndefined();
        expect(usage.recentTools).toBeUndefined();
      });
    });

  it('isolates the group-join source gate when the latest frame is not suppressed', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy', taskProgressInCard: true });
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      const receive = worker.listeners('message')[0];
      await receive({ type: 'turn_execution_started', turnId: 'om_turn', dispatchAttempt: 1, startedAtMs: Date.now() - 5_000 });
      await receive({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started',
        toolActivity: 'test', tools: [{ id: 'group-join-tool', state: 'started', activity: 'test', detail: 'group-join.test.ts' }] });
      ds.groupJoinStatusCard = { turnId: 'om_turn' } as any;
      // With no frame-level suppression, only the stronger source predicate can
      // prevent this group-join activity from reaching the public successor.
      ds.lastScreenStatusFromSuppressedFrame = false;
      const usage = getDaemonStreamingCardUsageSnapshot(ds, 'claude-code');
      expect(usage.toolActivity).toBeUndefined();
      expect(usage.toolDetail).toBeUndefined();
      expect(usage.toolActivityId).toBeUndefined();
      expect(usage.recentTools).toBeUndefined();
    });
  });

  it('advances previous_turn for a CLI without native usage', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'opencode', replyCardMode: 'legacy', usageDisplay: 'off' });
      ds.session.cliId = 'opencode';
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      syncUsageRefreshTimer(ds);
      refreshStreamingCardUsage(ds, { stateChange: true });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(ds.usageRefreshTimer).toBeDefined();

      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
      await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
      expect(patchedWaitingContent()).toContain(t('card.wait.elapsed', { seconds: 12 }, 'zh'));
    });
  });

  it('fans out Pending → Steer only after the completed-write receipt arrives', async () => {
    await withActivityClock(async () => {
      // Default beforeEach bot is claude-code (Claude family → Steer delivery class).
      ds.currentTurnId = 'om_next';
      ds.session.cliId = 'claude-code';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      // Mirror the Dashboard store: seed the row, then merge SSE patches over JSON.
      let row: Record<string, any> = JSON.parse(JSON.stringify(composeRowFromActive(ds, { includeTokenUsage: false })));
      const stopView = dashboardEventBus.subscribe((event: any) => {
        if (event.type !== 'session.update' || event.body.sessionId !== ds.session.sessionId) return;
        row = { ...row, ...JSON.parse(JSON.stringify(event.body.patch)) };
      });
      try {
        // Before the worker reports the queue observation: still in Botmux buffer → Pending.
        refreshStreamingCardUsage(ds, { stateChange: true });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(mocks.patch).toHaveBeenCalledTimes(1);
        expect(patchedHeaders().at(-1)).toContain(t('card.wait.dispatch.pending', undefined, 'zh'));
        expect(patchedWaitingContent()).toContain(
          t('card.wait.hint.dispatch.pending', { cliName: getCliDisplayName('claude-code') }, 'zh'));
        expect(row.waiting).toMatchObject({ reason: 'previous_turn', dispatch: { state: 'pending' } });

        // The pre-write queue observation alone must keep every surface Pending.
        await worker.listeners('message')[0]({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'write-next' });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(ds.typeAheadPromptTurnIds).toEqual(['om_next']);
        expect(mocks.patch).toHaveBeenCalledTimes(2);
        expect(patchedHeaders().at(-1)).toContain(t('card.wait.dispatch.pending', undefined, 'zh'));
        expect(row.waiting).toMatchObject({ reason: 'previous_turn', dispatch: { state: 'pending' } });

        // Only the completed-write receipt moves the projection to Steer.
        await worker.listeners('message')[0]({
          type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'write-next', delivery: { channel: 'adapter-write' },
        });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(mocks.patch).toHaveBeenCalledTimes(3);
        expect(patchedHeaders().at(-1)).toContain(t('card.wait.dispatch.steer', undefined, 'zh'));
        expect(patchedWaitingContent()).toContain(
          t('card.wait.hint.dispatch.steer', { cliName: getCliDisplayName('claude-code') }, 'zh'));
        expect(row.waiting).toMatchObject({
          reason: 'previous_turn', dispatch: { state: 'steer', cliId: 'claude-code' },
        });
      } finally {
        stopView();
      }
    });
  });

  it('keeps the private preview separate from the worker prompt', async () => {
    await withActivityClock(async () => {
      await beginActivity('codex', 'off');
      ds.chatType = 'p2p';
      ds.streamCardReplyTargetKey = 'plain:oc_bg';
      ds.session.turnReplyContexts = { om_preview: {
        target: { mode: 'plain', chatId: 'oc_bg' }, requesterIsBot: false, requesterOpenId: 'ou_a',
      } };
      (worker as any).send.mockReturnValue(true);
      const preview = 'send only this to the card';
      expect(sendWorkerInput(ds, { content: 'internal prompt' }, 'om_preview', { deliveryPreview: preview })).toBe(true);
      expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ preview: preview.slice(0, 20) }] });
      expect(JSON.stringify((worker as any).send.mock.calls)).not.toContain(preview);
    });
  });

  it.each(['codex-app', 'codex', 'traex', 'claude-code'] as const)('repaints the original %s card from a real follow-up admission', async cli => {
    await withActivityClock(async () => {
      await beginActivity(cli, 'off');
      (worker as any).send.mockReturnValue(true);
      ds.streamCardReplyTargetKey = 'plain:oc_bg';
      ds.session.turnReplyContexts = { om_next: {
        target: { mode: 'plain', chatId: 'oc_bg' }, requesterIsBot: false, requesterOpenId: 'ou_a',
      } };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_next' };
      const message = { content: 'hidden instructions', displayText: 'private text' };
      expect(sendWorkerInput(ds, message, 'om_next', { codexAppSteerable: true })).toBe(true);
      const check = async (key: string) => {
        await vi.waitFor(() => {
          const call = mocks.patch.mock.calls.at(-1)?.[0];
          expect(call?.path.message_id).toBe('om_card');
          const body = call.data.content;
          expect(body).not.toContain('hidden instructions');
          expect(body).not.toContain('private text');
          const lines = JSON.parse(body).elements.filter((e: any) => e.element_id === 'botmux_delivery');
          expect(lines).toHaveLength(1);
          expect(lines[0].content).toContain(t(key, undefined, 'zh'));
          expect(patchedWaitingContent()).toBeUndefined();
        });
      };
      await check('card.delivery.pending');
      const receive = worker.listeners('message')[0];
      await receive({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'w1' });
      await receive({ type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'w1', delivery: { channel: 'adapter-write' } });
      await check(cli === 'traex' ? 'card.delivery.queued' : 'card.delivery.written');
      if (cli === 'codex-app') {
        const dispatchId = ds.session.codexAppDispatchLedger?.find(e => e.turnId === 'om_next')?.dispatchId;
        expect(dispatchId).toBeTruthy();
        const event = { type: 'steer_progress', turnId: 'om_next', dispatchId, appTurnId: 'native' };
        await receive({ ...event, phase: 'attempt' });
        await check('card.delivery.steering');
        await receive({ ...event, phase: 'fallback' });
        await check('card.delivery.fallback');
      }
    });
  });

  it('renders the Queued state for a CLI without a native steer channel on the delivery edge', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'doubao', replyCardMode: 'legacy' });
      ds.session.cliId = 'doubao';
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      await worker.listeners('message')[0]({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'write-next' });
      await worker.listeners('message')[0]({
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'write-next', delivery: { channel: 'adapter-write' },
      });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(patchedHeaders().at(-1)).toContain(t('card.wait.dispatch.queued', undefined, 'zh'));
      expect(patchedWaitingContent()).toContain(
        t('card.wait.hint.dispatch.queued', { cliName: getCliDisplayName('doubao') }, 'zh'));
      expect(sessionWaiting(ds)?.dispatch).toMatchObject({ state: 'queued', cliId: 'doubao' });
    });
  });

  it('repaints an Antigravity waiting card out of Queued immediately on native_input_consumed even when usage display is off', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity', replyCardMode: 'legacy', usageDisplay: 'off' });
      ds.session.cliId = 'antigravity';
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      let row: Record<string, any> = JSON.parse(JSON.stringify(composeRowFromActive(ds, { includeTokenUsage: false })));
      const stopView = dashboardEventBus.subscribe((event: any) => {
        if (event.type !== 'session.update' || event.body.sessionId !== ds.session.sessionId) return;
        row = { ...row, ...JSON.parse(JSON.stringify(event.body.patch)) };
      });
      try {
        await worker.listeners('message')[0]({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'write-next' });
        await worker.listeners('message')[0]({
          type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'write-next', delivery: { channel: 'adapter-write' },
        });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(patchedHeaders().at(-1)).toContain(t('card.wait.dispatch.queued', undefined, 'zh'));
        expect(ds.usageRefreshTimer).toBeDefined();

        // Advance one waiting tick so the card visibly shows elapsed wait seconds.
        await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(patchedWaitingContent()).toContain(t('card.wait.elapsed', { seconds: 12 }, 'zh'));
        const patchesBeforeConsumed = mocks.patch.mock.calls.length;

        // Antigravity absorbs the follow-up mid-turn and emits native_input_consumed
        // without any idle edge or screen_update. The card must repaint immediately
        // out of Queued to working and disarm the waiting-only refresh timer.
        await worker.listeners('message')[0]({
          type: 'native_input_consumed',
          turnId: 'om_next',
          proofKind: 'antigravity_transcript_user_input',
        });
        await vi.waitFor(() => expect(mocks.patch.mock.calls.length).toBe(patchesBeforeConsumed + 1));
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(sessionWaiting(ds)).toBeUndefined();
        expect(row.waiting).toBeNull();
        expect(patchedHeaders().at(-1)).toContain(t('card.status.working', undefined, 'zh'));
        expect(patchedHeaders().at(-1)).not.toContain(t('card.wait.dispatch.queued', undefined, 'zh'));
        expect(patchedWaitingContent()).toBeUndefined();
        expect(usageRefreshShouldRun(ds)).toBe(false);

        // No further periodic card PATCHes once both usage display and waiting are inactive.
        await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS * 2);
        expect(mocks.patch.mock.calls.length).toBe(patchesBeforeConsumed + 1);
      } finally {
        stopView();
      }
    });
  });

  it('ignores an obsolete Antigravity dispatchAttempt and repaints only when the current attempt is consumed', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity', replyCardMode: 'legacy', usageDisplay: 'off' });
      ds.session.cliId = 'antigravity';
      ds.currentTurnId = 'om_next';
      ds.turnDispatchAttemptHighWater = { turnId: 'om_next', dispatchAttempt: 2 };
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      await worker.listeners('message')[0]({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'write-next' });
      await worker.listeners('message')[0]({
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'write-next', delivery: { channel: 'adapter-write' },
      });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      const patchesBeforeConsumed = mocks.patch.mock.calls.length;

      await worker.listeners('message')[0]({
        type: 'native_input_consumed',
        turnId: 'om_next',
        dispatchAttempt: 1,
        proofKind: 'antigravity_transcript_user_input',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionWaiting(ds)?.dispatch).toMatchObject({ state: 'queued', cliId: 'antigravity' });
      expect(mocks.patch.mock.calls.length).toBe(patchesBeforeConsumed);

      await worker.listeners('message')[0]({
        type: 'native_input_consumed',
        turnId: 'om_next',
        dispatchAttempt: 2,
        proofKind: 'antigravity_transcript_user_input',
      });
      await vi.waitFor(() => expect(mocks.patch.mock.calls.length).toBe(patchesBeforeConsumed + 1));
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(sessionWaiting(ds)).toBeUndefined();
      expect(patchedHeaders().at(-1)).toContain(t('card.status.working', undefined, 'zh'));
    });
  });

  it('does not overwrite a stalled Antigravity waiting card on native_input_consumed', async () => {
    await withActivityClock(async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity', replyCardMode: 'legacy', usageDisplay: 'off' });
      ds.session.cliId = 'antigravity';
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      await worker.listeners('message')[0]({ type: 'type_ahead_queued', turnId: 'om_next', writeId: 'write-next' });
      await worker.listeners('message')[0]({
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: 'write-next', delivery: { channel: 'adapter-write' },
      });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));

      armStartingCardHealth(ds, 'om_next', 'om_card', (_entry, onSettled) => onSettled(true), {
        delayMs: 1,
        visiblyStarting: false,
      });
      await vi.waitFor(() => expect(startingCardHealthStalledStatus(ds, 'om_next')).toBe('stalled'));
      const patchesBeforeConsumed = mocks.patch.mock.calls.length;

      await worker.listeners('message')[0]({
        type: 'native_input_consumed',
        turnId: 'om_next',
        proofKind: 'antigravity_transcript_user_input',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(startingCardHealthStalledStatus(ds, 'om_next')).toBe('stalled');
      expect(mocks.patch.mock.calls.length).toBe(patchesBeforeConsumed);
    });
  });

  it.each(['footer', 'off'] as const)('does not PATCH for backgroundTasks alone with usage %s; the shared timer serves only Dashboard SSE', async usageDisplay => {
    await withActivityClock(async () => {
      await beginActivity('traex', usageDisplay);
      ds.backgroundTaskCount = 2;
      expect(streamCardLabel(ds)).toEqual({ backgroundTasks: 2 });
      expect(usageRefreshShouldRun(ds)).toBe(false);
      syncUsageRefreshTimer(ds);
      expect(ds.usageRefreshTimer).toBeDefined();
      await vi.advanceTimersByTimeAsync(36_000);
      expect(mocks.patch).not.toHaveBeenCalled();
    });
  });

  it('does not rewrite a previous generation execution record or PATCH for it', async () => {
    await withActivityClock(async () => {
      await beginActivity('traex', 'streaming');
      const key = JSON.stringify(['om_turn', 1]);
      const stale = { startedAtMs: Date.now() - 2000, lastProgressAtMs: Date.now() - 1000, workerGeneration: 0, stage: 'model_output' as const };
      ds.replyExecutionStarts!.set(key, stale);
      const before = { ...stale };
      await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(ds.replyExecutionStarts!.get(key)).toEqual(before);
      expect(mocks.patch).not.toHaveBeenCalled();
    });
  });

  it('updates progress age for repeated stages without additional PATCH, and PATCHes a new stage once', async () => {
    await withActivityClock(async () => {
      await beginActivity('traex', 'streaming');
      const input = { type: 'turn_progress' as const, turnId: 'om_turn', dispatchAttempt: 1, stage: 'model_output' as const };
      await worker.listeners('message')[0](input);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      mocks.patch.mockClear();
      let lastProgressAtMs = 0;
      for (let n = 0; n < 20; n++) {
        await vi.advanceTimersByTimeAsync(100);
        lastProgressAtMs = Date.now();
        await worker.listeners('message')[0](input);
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      }
      expect(mocks.patch).not.toHaveBeenCalled();
      expect(ds.replyExecutionStarts!.get(JSON.stringify(['om_turn', 1]))!.lastProgressAtMs).toBe(lastProgressAtMs);
      await worker.listeners('message')[0]({ ...input, stage: 'tool_started' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch).toHaveBeenCalledTimes(1);
      expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool' });
    });
  });
});

describe('Dashboard execution activity patches', () => {
  /** Rows as the Dashboard store holds them: snapshot, then every SSE patch merged over it after a JSON round trip. */
  function dashboardRow(): { current: () => Record<string, any>; stop: () => void } {
    let row: Record<string, any> = JSON.parse(JSON.stringify(composeRowFromActive(ds, { includeTokenUsage: false })));
    const stop = dashboardEventBus.subscribe((event: any) => {
      if (event.type !== 'session.update' || event.body.sessionId !== ds.session.sessionId) return;
      row = { ...row, ...JSON.parse(JSON.stringify(event.body.patch)) };
    });
    return { current: () => row, stop };
  }
  /** Returns the execution start the worker reported (waitFor advances a faked clock). */
  async function startTurn(turnId: string): Promise<number> {
    ds.currentTurnId = turnId;
    markSessionActivity(ds, Date.now());
    const startedAtMs = Date.now();
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: Date.now(), turnId, dispatchAttempt: 1 });
    await worker.listeners('message')[0]({ type: 'turn_execution_started', turnId, dispatchAttempt: 1, startedAtMs });
    await worker.listeners('message')[0]({ type: 'screen_update', content: 'screen', status: 'working', turnId });
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
    return startedAtMs;
  }
  async function settle(turnId: string): Promise<void> {
    await worker.listeners('message')[0]({ type: 'screen_update', content: 'screen', status: 'idle', turnId });
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
  }

  it('keeps a follow-up on the kanban when the activity patch invalidates the previous result', async () => {
    const at = Date.now() - 1_000;
    ds.lastScreenStatus = 'idle';
    ds.lastMessageAt = at;
    ds.session.lastMessageAt = new Date(at).toISOString();
    ds.session.lastTurn = { turnId: 'om_previous', outcome: 'delivered', at };
    const view = dashboardRow();
    try {
      expect(isOffBoardIdle(view.current())).toBe(false);
      ds.currentTurnId = 'om_follow_up';
      markSessionActivity(ds, at + 1_000);
      expect(view.current().lastMessageAt).toBe(at + 1_000);
      expect(view.current().status).toBe('idle');
      expect(isOffBoardIdle(view.current())).toBe(false);
    } finally { view.stop(); }
  });

  it('publishes background count changes and clearing without requiring a status edge', async () => {
    ds.lastScreenStatus = 'idle';
    const view = dashboardRow();
    try {
      await screenUpdate('idle', 2);
      expect(view.current().backgroundTaskCount).toBe(2);
      await screenUpdate('idle', 1);
      expect(view.current().backgroundTaskCount).toBe(1);
      await screenUpdate('idle');
      expect(view.current().backgroundTaskCount ?? null).toBeNull();
    } finally { view.stop(); }
  });

  it('publishes capacity entry and exit to the merged row even when card queue notify is off', async () => {
    await withActivityClock(async () => {
      await beginActivity('traex', 'off');
      mergeDashboardConfig({ modelQueueNotify: false });
      const view = dashboardRow();
      try {
        await activityScreen('◆ Queued for capacity (3s • esc to interrupt)');
        expect(view.current().waiting).toMatchObject({ reason: 'model_capacity' });
        await activityScreen('✧ Thinking… (5s • esc to interrupt)');
        expect(view.current().waiting ?? null).toBeNull();
      } finally { view.stop(); }
    });
  });

  it('clears tool waiting through the working to idle status patch', async () => {
    await withActivityClock(async () => {
      await beginActivity('codex', 'off');
      const view = dashboardRow();
      try {
        await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started' });
        expect(view.current().waiting).toMatchObject({ reason: 'tool' });
        await settle('om_turn');
        expect(view.current().status).toBe('idle');
        expect(view.current().waiting ?? null).toBeNull();
      } finally { view.stop(); }
    });
  });

  it('clears tool waiting through a screenshot idle status patch', async () => {
    await withActivityClock(async () => {
      await beginActivity('codex', 'off');
      const view = dashboardRow();
      try {
        await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started' });
        expect(view.current().waiting).toMatchObject({ reason: 'tool' });
        await worker.listeners('message')[0]({ type: 'screenshot_uploaded', imageKey: 'img_idle',
          status: 'idle', turnId: 'om_turn', dispatchAttempt: 1, captureRevision: 1 });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(view.current().status).toBe('idle');
        expect(view.current().waiting ?? null).toBeNull();
      } finally { view.stop(); }
    });
  });

  it('clears cli_start on prompt_ready in the merged row', async () => {
    await withActivityClock(async () => {
      ds.currentTurnId = 'om_turn';
      ds.lastScreenStatus = 'starting';
      ds.workerReady = false;
      ds.cliReady = false;
      expect(sessionWaiting(ds)).toMatchObject({ reason: 'cli_start' });
      const view = dashboardRow();
      try {
        expect(view.current().waiting).toMatchObject({ reason: 'cli_start' });
        await worker.listeners('message')[0]({ type: 'prompt_ready' });
        expect(sessionWaiting(ds)).toBeUndefined();
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(view.current().waiting ?? null).toBeNull();
      } finally { view.stop(); }
    });
  });

  it('clears previous_turn when capture promotes the exact waiting card target', async () => {
    await withActivityClock(async () => {
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: ds.workerGeneration!, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 };
      ds.streamCardDisplayTarget = { messageId: 'om_card', publication: 1,
        mode: 'waiting-exact-turn', turnId: 'om_next' };
      expect(sessionWaiting(ds)).toMatchObject({ reason: 'previous_turn' });
      const view = dashboardRow();
      try {
        expect(view.current().waiting).toMatchObject({ reason: 'previous_turn' });
        await worker.listeners('message')[0]({ type: 'capture_identity', revision: 2,
          turnId: 'om_next', dispatchAttempt: 1 });
        await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
        expect(view.current().waiting ?? null).toBeNull();
      } finally { view.stop(); }
    });
  });

  it('releases an excluded HTTP round after its terminal without inventing a new result', async () => {
    const at = Date.now() - 10_000;
    ds.lastScreenStatus = 'idle';
    ds.lastMessageAt = at;
    ds.session.lastMessageAt = new Date(at).toISOString();
    ds.session.lastTurn = { turnId: 'om_previous', outcome: 'no_output', at };
    ds.currentTurnId = 'om_turn';
    ds.asyncTriggerResults = new Map([
      ['om_turn', { status: 'pending', createdAt: at + 1_000 }],
    ]) as any;
    const view = dashboardRow();
    try {
      expect(isOffBoardIdle(view.current())).toBe(true);
      markSessionActivity(ds, at + 1_000);
      expect(isOffBoardIdle(view.current())).toBe(false);
      await screenUpdate('working');
      await screenUpdate('idle');
      await worker.listeners('message')[0]({
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_turn', status: 'completed', outputDisposition: 'nothing_to_send',
      });
      expect(ds.asyncTriggerResults.get('om_turn')?.status).toBe('completed');
      expect(ds.session.lastTurn).toEqual({
        turnId: 'om_previous', outcome: 'no_output', at, heldThrough: at + 1_000,
      });
      expect(view.current().status).toBe('idle');
      expect(isOffBoardIdle(view.current())).toBe(true);
    } finally { view.stop(); }
  });

  it('does not let a late excluded terminal cover activity published before currentTurnId changes', async () => {
    const t0 = Date.now() - 10_000;
    const t1 = t0 + 1_000;
    const t2 = t0 + 2_000;
    ds.lastScreenStatus = 'idle';
    ds.lastMessageAt = t0;
    ds.session.lastMessageAt = new Date(t0).toISOString();
    ds.session.lastTurn = { turnId: 'om_previous', outcome: 'no_output', at: t0 };
    ds.currentTurnId = 'om_http';
    ds.asyncTriggerResults = new Map([
      ['om_http', { status: 'pending', createdAt: t1 }],
    ]) as any;
    const view = dashboardRow();
    try {
      markSessionActivity(ds, t1);
      // Production publishes the human activity before beginNewTurn changes
      // currentTurnId. The old excluded terminal can arrive inside this window.
      markSessionActivity(ds, t2, { human: true });
      expect(ds.currentTurnId).toBe('om_http');
      await worker.listeners('message')[0]({
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_http', status: 'completed', outputDisposition: 'nothing_to_send',
      });
      expect(ds.asyncTriggerResults.get('om_http')?.status).toBe('completed');
      expect(ds.lastMessageAt).toBe(t2);
      expect(ds.session.lastTurn).toEqual({ turnId: 'om_previous', outcome: 'no_output', at: t0, heldThrough: t1 });
      expect(isOffBoardIdle(composeRowFromActive(ds))).toBe(false);
      expect(isOffBoardIdle(view.current())).toBe(false);

      ds.currentTurnId = 'om_human';
      await worker.listeners('message')[0]({
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_human', status: 'completed',
      });
      await vi.waitFor(() => expect(ds.session.lastTurn).toMatchObject({ turnId: 'om_human', outcome: 'no_output' }));
      await vi.waitFor(() => expect(view.current().lastTurn?.turnId).toBe('om_human'));
      expect(isOffBoardIdle(view.current())).toBe(true);
    } finally { view.stop(); }
  });

  it('releases a restored excluded round without currentTurnId using its ledger timestamp', async () => {
    const t0 = Date.now() - 10_000;
    const t1 = t0 + 1_000;
    ds.lastScreenStatus = 'idle';
    ds.lastMessageAt = t1;
    ds.session.lastMessageAt = new Date(t1).toISOString();
    ds.session.lastTurn = { turnId: 'om_previous', outcome: 'no_output', at: t0 };
    ds.currentTurnId = undefined;
    ds.asyncTriggerResults = new Map([
      ['om_http', { status: 'pending', createdAt: t1 }],
    ]) as any;
    const view = dashboardRow();
    try {
      expect(isOffBoardIdle(view.current())).toBe(false);
      await worker.listeners('message')[0]({
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_http', status: 'completed', outputDisposition: 'nothing_to_send',
      });
      expect(ds.asyncTriggerResults.get('om_http')?.status).toBe('completed');
      expect(ds.session.lastTurn).toEqual({ turnId: 'om_previous', outcome: 'no_output', at: t0, heldThrough: t1 });
      expect(isOffBoardIdle(view.current())).toBe(true);
    } finally { view.stop(); }
  });

  it('retries an excluded wait terminal after a heldThrough write failure without duplicating SSE', async () => {
    const t0 = Date.now() - 10_000;
    const t1 = t0 + 1_000;
    ds.lastScreenStatus = 'idle';
    ds.lastMessageAt = t1;
    ds.session.lastMessageAt = new Date(t1).toISOString();
    ds.session.lastTurn = { turnId: 'om_previous', outcome: 'no_output', at: t0 };
    ds.currentTurnId = 'om_wait';
    ds.pendingWaitPromises = new Map([
      ['om_wait', { resolve: vi.fn(), reject: vi.fn(), createdAt: t1 }],
    ]);
    const view = dashboardRow();
    const lastTurnEvents: unknown[] = [];
    const off = dashboardEventBus.subscribe((event: any) => {
      if (event.type === 'session.update' && event.body.sessionId === ds.session.sessionId
        && event.body.patch.lastTurn) lastTurnEvents.push(event.body.patch.lastTurn);
    });
    const write = vi.spyOn(sessionStore, 'updateSession').mockImplementationOnce(() => { throw new Error('injected write failure'); });
    try {
      const terminal = {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_wait', status: 'failed', errorCode: 'provider_error',
      };
      await worker.listeners('message')[0](terminal);
      expect(ds.session.lastTurn).toEqual({ turnId: 'om_previous', outcome: 'no_output', at: t0 });
      expect(lastTurnEvents).toHaveLength(0);
      expect(ds.pendingWaitPromises?.has('om_wait')).toBe(false);

      await worker.listeners('message')[0](terminal);
      expect(ds.session.lastTurn).toEqual({ turnId: 'om_previous', outcome: 'no_output', at: t0, heldThrough: t1 });
      expect(lastTurnEvents).toHaveLength(1);
      expect(view.current().lastTurn?.heldThrough).toBe(t1);

      await worker.listeners('message')[0](terminal);
      expect(lastTurnEvents).toHaveLength(1);
    } finally {
      write.mockRestore();
      off();
      view.stop();
    }
  });

  it('replaces a settled turn\'s observation instead of carrying it into the next turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ds.lastScreenStatus = 'idle';
    const view = dashboardRow();
    try {
      const turnOneStart = await startTurn('om_turn');
      vi.setSystemTime(Date.now() + 30_000);
      expect(view.current().executionActivity?.startedAtMs).toBe(turnOneStart);
      await settle('om_turn');
      expect(view.current().executionActivity ?? null).toBeNull();
      vi.setSystemTime(Date.now() + 600_000);
      const turnTwoStart = await startTurn('om_turn_2');
      vi.setSystemTime(turnTwoStart + 5_000);
      expect(view.current().executionActivity?.startedAtMs).toBe(turnTwoStart);
      // The row was measured at the turn start; the live view advances it with the render clock.
      expect(normalizeExecutionActivity(view.current().executionActivity, Date.now())).toMatchObject({ elapsedSeconds: 5 });
    } finally { view.stop(); vi.useRealTimers(); }
  });

  it('picks up the turn start when the working edge arrived before it', async () => {
    ds.lastScreenStatus = 'idle';
    const view = dashboardRow();
    try {
      ds.currentTurnId = 'om_turn';
      await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, turnId: 'om_turn', dispatchAttempt: 1 });
      await worker.listeners('message')[0]({ type: 'screen_update', content: 'screen', status: 'working', turnId: 'om_turn' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(view.current().executionActivity).toMatchObject({ phase: 'unknown', source: 'unavailable' });
      const startedAtMs = Date.now();
      await worker.listeners('message')[0]({ type: 'turn_execution_started', turnId: 'om_turn', dispatchAttempt: 1, startedAtMs });
      expect(view.current().executionActivity).toMatchObject({ source: 'turn-start', startedAtMs });
    } finally { view.stop(); }
  });

  it('keeps lastMessageAt on the last routed input while the CLI reports progress (display time follows progress)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'traex', replyCardMode: 'legacy' });
    ds.session.cliId = 'traex';
    ds.lastScreenStatus = 'idle';
    const view = dashboardRow();
    try {
      await startTurn('om_turn');
      const inputAt = Date.parse(ds.session.lastMessageAt!);
      vi.setSystemTime(Date.now() + 45_000);
      await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt: 1, stage: 'tool_started' });
      expect(view.current().executionActivity).toMatchObject({ phase: 'tool', lastProgressAtMs: Date.now() });
      expect(view.current().lastMessageAt).toBe(inputAt);
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).lastMessageAt).toBe(inputAt);
      // The 「最近」/「更新于」 display reads the separate activity time, which does follow progress.
      expect(sessionLastActivityAt(view.current())).toBe(Date.now());
      expect(sessionLastActivityAt(composeRowFromActive(ds, { includeTokenUsage: false }) as any)).toBe(Date.now());
    } finally { view.stop(); vi.useRealTimers(); }
  });

  it('does not count the write itself as the last execution activity', async () => {
    ds.lastScreenStatus = 'idle';
    await startTurn('om_turn');
    const activity = composeRowFromActive(ds, { includeTokenUsage: false }).executionActivity;
    expect(activity).toMatchObject({ phase: 'unknown', source: 'turn-start' });
    expect(activity).not.toHaveProperty('lastProgressAtMs');
  });

  it.each(['streaming', 'footer', 'off'] as const)('adds verified elapsed time under the working header (usage %s)', async usageDisplay => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy', usageDisplay });
    ds.lastScreenStatus = 'idle';
    await startTurn('om_turn');
    expect(composeRowFromActive(ds, { includeTokenUsage: false }).executionActivity).toMatchObject({ source: 'turn-start' });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working', workerAlive: true });
    expect(patchedHeaders().at(-1)).toContain(t('card.status.working', undefined, 'zh'));
    if (usageDisplay !== 'streaming') expect(usageRefreshShouldRun(ds)).toBe(false);
  });
});

describe('background-wait label on the live card', () => {
  it('keeps current capture tuples intact and rejects superseded or mismatching activity', async () => {
    ds.session.cliId = 'traex'; ds.currentTurnId = 'om_turn';
    type Execution = NonNullable<DaemonSession['replyExecutionStarts']> extends Map<string, infer V> ? V : never;
    const execution: Execution = { startedAtMs: Date.now() - 1000, workerGeneration: ds.workerGeneration!, stage: 'tool_started' };
    ds.replyExecutionStarts = new Map([
      [JSON.stringify(['om_turn', 1]), execution],
      [JSON.stringify(['om_turn', 2]), { ...execution, stage: 'tool_returned' }],
      [JSON.stringify(['om_other', 1]), execution],
    ]);
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, turnId: 'om_turn', dispatchAttempt: 1 });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool' });
    ds.turnDispatchAttemptHighWater = { turnId: 'om_turn', dispatchAttempt: 2 };
    expect(streamCardLabel(ds)).toBeUndefined();
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 2, turnId: 'om_turn', dispatchAttempt: 2 });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    ds.managedTurnOrigin = { turnId: 'om_turn', dispatchAttempt: 2 } as NonNullable<DaemonSession['managedTurnOrigin']>;
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 3, turnId: 'om_other', dispatchAttempt: 1 });
    expect(streamCardLabel(ds)).toBeUndefined();
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 4 });
    expect(streamCardLabel(ds)).toBeUndefined();
    ds.captureIdentity = undefined;
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
  });

  it('carries real Trae transcript tool activity through the native bridge into the card', async () => {
    ds.session.cliId = 'traex'; ds.currentTurnId = 'om_turn';
    const input = { turnId: 'om_turn', dispatchAttempt: 1 };
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, ...input });
    await worker.listeners('message')[0]({ type: 'turn_execution_started', ...input, startedAtMs: Date.now() - 1000 });
    const pending: Promise<unknown>[] = []; const published: unknown[] = [];
    const observe = loadWorkerFunction('observeCotEntries', {
      lastInitConfig: { cliId: 'traex', noProgressNotify: { cliEnabled: false } },
      send: (message: unknown) => { published.push(message); pending.push(worker.listeners('message')[0](message)); },
      thinkingTurnKey: 'om_turn|1', thinkingTotalChars: 60_000,
      THINKING_ACCUMULATED_CAP: 60_000, thinkingCapNoted: true,
    });
    const path = join(home, 'native-tool.jsonl'); const now = Date.now();
    writeFileSync(path, [
      { timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'execute task', turn_id: 'native-turn' } },
      { timestamp: new Date(now + 1).toISOString(), type: 'history_mutation', payload: { version: 1, commit_id: 'native-turn', turn_id: 'native-turn', operation: 'append',
        items: [{ type: 'function_call', call_id: 'tool', name: 'read_file', arguments: '{"path":"private-argument"}' }] } },
    ].map(value => JSON.stringify(value) + '\n').join(''));
    const queue = new CodexBridgeQueue(Date.now);
    queue.mark('om_turn', 'execute task', now - 1, 1);
    queue.setCotObserver((entries, turn) => observe(entries, turn));
    queue.ingest(drainTraexRollout(path, 0).events);
    await Promise.all(pending);
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
    // read_file is classified as the coarse `read` activity label by
    // classifyToolActivity; only the enum crosses the bridge, never its args.
    expect(published).toEqual([{
      type: 'turn_progress', ...input, stage: 'tool_started', toolActivity: 'read',
      tools: [{ id: 'tool', state: 'started', activity: 'read' }],
    }]);
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool' });
    expect(JSON.stringify(published)).not.toContain('private-argument');
  });

  it.each(['off', 'footer'] as const)('refreshes activity while token usage is %s', async usageDisplay => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'traex', replyCardMode: 'legacy', usageDisplay });
      ds.session.cliId = 'traex'; ds.currentTurnId = 'om_turn';
      const input = { turnId: 'om_turn', dispatchAttempt: 1 };
      await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, ...input });
      await worker.listeners('message')[0]({ type: 'turn_execution_started', ...input, startedAtMs: Date.now() - 1000 });
      await worker.listeners('message')[0]({ type: 'turn_progress', ...input, stage: 'tool_started' });
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(ds.usageRefreshTimer).toBeDefined();
      const before = mocks.patch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(36_000);
      await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
      expect(mocks.patch.mock.calls.length).toBeGreaterThan(before);
      expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool', progressAgeSeconds: 36 });
    } finally {
      if (ds.usageRefreshTimer) clearInterval(ds.usageRefreshTimer);
      ds.usageRefreshTimer = undefined; vi.useRealTimers();
    }
  });

  it('keeps the Codex App queue count off a live Codex CLI card', async () => {
    ds.session.cliId = 'codex';
    ds.currentTurnId = 'om_live';
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, turnId: 'om_live' });
    await worker.listeners('message')[0]({ type: 'turn_execution_started', turnId: 'om_live', startedAtMs: Date.now() - 5000 });
    await worker.listeners('message')[0]({ type: 'worker_queue_state', pendingCount: 2, oldestEnqueuedAt: null });
    const label = streamCardLabel(ds);
    expect(label).toHaveProperty('activity');
    expect(label).not.toHaveProperty('queuedMessages');
  });

  it('shows only a known queue count on the live Codex App card', async () => {
    ds.session.cliId = 'codex-app';
    ds.currentTurnId = 'om_live';
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, turnId: 'om_live' });
    await worker.listeners('message')[0]({ type: 'turn_execution_started', turnId: 'om_live', startedAtMs: Date.now() - 5000 });
    expect(streamCardLabel(ds)).not.toHaveProperty('queuedMessages');
    await worker.listeners('message')[0]({ type: 'worker_queue_state', pendingCount: 2, oldestEnqueuedAt: null });
    expect(streamCardLabel(ds)).toMatchObject({ queuedMessages: 2 });
    await worker.listeners('message')[0]({ type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });
    expect(streamCardLabel(ds)).not.toHaveProperty('queuedMessages');
    await worker.listeners('message')[0]({ type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: null });
    ds.lastScreenStatus = 'working';
    expect(streamCardLabel(ds)).toMatchObject({ queuedMessages: 1 });
    // The silent turn can start before it replaces the previous visible capture.
    armSilentScheduledTurn(ds, 'schedule:poll:queue');
    expect(streamCardLabel(ds) ?? {}).not.toHaveProperty('queuedMessages');
  });

  it.each([undefined, 1])('uses exact native turn progress at attempt %s and drops it on a successor', async dispatchAttempt => {
    ds.session.cliId = 'traex';
    ds.currentTurnId = 'om_turn';
    await worker.listeners('message')[0]({ type: 'capture_identity', revision: 1, turnId: 'om_turn', dispatchAttempt });
    await worker.listeners('message')[0]({ type: 'turn_execution_started', turnId: 'om_turn', dispatchAttempt, startedAtMs: Date.now() - 60_000 });
    await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt, stage: 'tool_started' });
    await vi.waitFor(() => expect(ds.cardPatchInFlight ?? false).toBe(false));
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool' });
    const content = JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content);
    expect(content.elements.some((element: any) => element.element_id === 'botmux_stream_activity')).toBe(true);
    await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_other', dispatchAttempt, stage: 'tool_returned' });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'tool' });
    await worker.listeners('message')[0]({ type: 'turn_progress', turnId: 'om_turn', dispatchAttempt, stage: 'tool_returned' });
    expect(streamCardLabel(ds)).toMatchObject({ activity: 'working' });
    ds.currentTurnId = 'om_successor';
    expect(streamCardLabel(ds)).toBeUndefined();
  });

  it('patches the header when only the background count changes', async () => {
    await screenUpdate('working');
    expect(mocks.patch).not.toHaveBeenCalled();

    await screenUpdate('working', 2);
    expect(ds.backgroundTaskCount).toBe(2);
    expect(streamCardLabel(ds)).toEqual({ backgroundTasks: 2 });
    expect(patchedHeaders().at(-1)).toContain('主回合已结束 · 后台子任务运行中（2）');

    // Same status, same count: nothing to redraw.
    await screenUpdate('working', 2);
    expect(mocks.patch).toHaveBeenCalledTimes(1);

    await screenUpdate('working', 1);
    expect(patchedHeaders().at(-1)).toContain('后台子任务运行中（1）');

    // The worker drops the field once the main agent works again.
    await screenUpdate('working');
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(patchedHeaders().at(-1)).toContain('工作中');
    expect(mocks.patch).toHaveBeenCalledTimes(3);
  });

  it('shows the label over idle too, and falls back to the idle label when the work is done', async () => {
    ds.completedIdleTurnId = 'om_turn';
    await screenUpdate('idle', 1);
    expect(patchedHeaders().at(-1)).toContain('后台子任务运行中（1）');
    await screenUpdate('idle');
    expect(patchedHeaders().at(-1)).toContain('✓ 本轮已结束 · 等待输入');
    expect(streamCardLabel(ds)).toBe('completed');
  });

  it('ignores the count under a status it does not describe', async () => {
    await screenUpdate('limited', 3);
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(patchedHeaders().every(header => !header.includes('后台子任务'))).toBe(true);
  });
});

// The same frame also carries the transcript's latest served model request,
// which the idle auto-compact times the prompt cache from.
describe('last served model request on screen_update', () => {
  it('keeps the latest proof of a cache read and of use; an older or missing report never moves them back', async () => {
    const read = Date.now() - 10 * 60_000;
    const used = read - 5 * 60_000;
    await screenUpdate('working', 1, { lastModelRequestAt: read, lastActivityRequestAt: used });
    expect([ds.lastModelRequestAt, ds.lastActivityRequestAt]).toEqual([read, used]);
    await screenUpdate('idle', 1, { lastModelRequestAt: read - 60_000, lastActivityRequestAt: used - 60_000 });
    await screenUpdate('idle', 1);
    expect([ds.lastModelRequestAt, ds.lastActivityRequestAt]).toEqual([read, used]);
    await screenUpdate('idle', undefined, { lastModelRequestAt: read + 60_000, lastActivityRequestAt: read + 60_000 });
    expect([ds.lastModelRequestAt, ds.lastActivityRequestAt]).toEqual([read + 60_000, read + 60_000]);
  });
});

describe('away-summary pending on screen_update', () => {
  it('mirrors the worker pending flag in both directions', async () => {
    await screenUpdate('idle', 1, { awaySummaryPending: true });
    expect(ds.awaySummaryPending).toBe(true);
    await screenUpdate('idle', 1, { awaySummaryPending: false });
    expect(ds.awaySummaryPending).toBe(false);
  });
});

describe('editable next step after a silent schedule', () => {
  const turnId = 'schedule:poll:1';

  function restoredOwner(session = sessionStore.getSessionFresh(ds.session.sessionId)!) {
    return currentNextStepTurnId({ session, lastMessageAt: Date.parse(session.lastMessageAt!),
      lastCliInputTurnId: session.lastCliInputTurnId } as DaemonSession);
  }

  function holdReply(replyTurnId = 'om_turn', runId = '1') {
    const at = Date.now();
    const scheduledTurnId = `schedule:poll:${runId}`;
    ds.session.lastTurn = { turnId: replyTurnId, outcome: 'delivered', at: at - 1, startedAt: at - 2 };
    ds.session.scheduledRun = { taskId: 'poll', runId, turnId: scheduledTurnId, silent: true };
    ds.session.silentScheduleNextStep = { replyTurnId, scheduledTurnId, at, since: at };
    ds.session.lastCliInputTurnId = scheduledTurnId;
    ds.currentReplyTarget!.turnId = replyTurnId;
    ds.lastMessageAt = at;
    ds.session.lastMessageAt = new Date(at).toISOString();
    sessionStore.updateSession(ds.session);
    expect(currentNextStepTurnId(ds)).toBe(replyTurnId);
    expect(restoredOwner()).toBe(replyTurnId);
    return scheduledTurnId;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    holdReply();
  });
  afterEach(() => {
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    vi.useRealTimers();
  });

  it.each(['cancelled', 'failed', 'ambiguous'] as const)('does not restore %s as quiet success', async status => {
    const result = await recordTurnOutcome(ds, { turnId, status, errorCode: 'codex_turn_aborted' },
      { recoveryHandled: status === 'failed', isFinalDelivered: () => false });
    expect(result?.outcome).toBe('no_output');
    expect(restoredOwner()).toBeUndefined();
  });

  it.each([0, 5000])('persists direct terminal takeover at +%i ms', async delay => {
    vi.setSystemTime(ds.lastMessageAt + delay);
    await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true, at: Date.now() });
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    expect(restoredOwner()).toBeUndefined();
  });

  it('persists a final receipt before the terminal arrives', () => {
    noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    expect(restoredOwner()).toBeUndefined();
  });

  it.each(['terminal', 'receipt'])('remembers a failed %s revocation across immediate store restart', async source => {
    const id = ds.session.sessionId;
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    if (source === 'terminal') {
      await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true, at: Date.now() });
    } else {
      noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    }
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    sessionStore.init(APP);
    const restarted = sessionStore.getOwnedSession(id)!;
    expect(restarted).not.toBe(ds.session);
    expect(restoredOwner(restarted)).toBeUndefined();
    sessionStore.updateSessionTag(id, tag => tag);
    expect(restoredOwner()).toBeUndefined();
    ds.session = restarted;
    holdReply('om_new', '2');
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(id)!)).toBe('om_new');
  });

  it.each(['terminal', 'receipt', 'continuation', 'lineage'])('keeps a failed revocation through a fresh row write (%s)', async source => {
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    if (source !== 'receipt') {
      await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true, at: Date.now() });
    } else {
      noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    }
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    expect(restoredOwner()).toBe('om_turn');
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    if (source === 'continuation') {
      ds.session.deploymentContinuation = { state: 'cancelled', turnId: 'om_turn' };
      sessionStore.updateDeploymentContinuation(ds.session, undefined);
    } else if (source === 'lineage') {
      sessionStore.persistActiveRemoteLineageExact(ds.session.sessionId, 'remote');
    } else {
      sessionStore.updateSessionTag(ds.session.sessionId, tag => tag);
    }
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual([undefined, undefined]);
  });

  it('keeps the newest terminal takeover when an older fallback spans many replies', async () => {
    const retireBatch = (prefix: string) => {
      for (let i = 0; i < 300; i++) {
        vi.setSystemTime(Date.now() + 60_000);
        retireSilentNextStep(ds.session, `${prefix}_${i}`);
      }
    };
    retireBatch('old');
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    retireBatch('new');
    delete ds.session.scheduledRun;
    ds.session.lastCliInputTurnId = ds.currentTurnId = ds.currentReplyTarget!.turnId = 'om_latest';
    ds.session.lastTurn = { turnId: 'om_latest', outcome: 'delivered', at: Date.now(), startedAt: Date.now() - 1 };
    sessionStore.updateSession(ds.session);
    expect(restoredOwner()).toBe('om_latest');
    await worker.listeners('message')[0]({ type: 'direct_submit_started', directSubmitId: 'latest' });
    expect(restoredOwner()).toBeUndefined();
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBeUndefined();
  });

  it.each(['before', 'after', 'between replies'])('keeps revocation when the cached object changes %s', when => {
    const id = ds.session.sessionId;
    let current = turnId;
    if (when === 'between replies') {
      noteFinalOutputReceipt(ds, turnId, { text: 'first' });
      vi.setSystemTime(Date.now() + 1000);
      current = holdReply('om_later', '2');
    }
    const snapshot = sessionStore.getSessionFresh(id)!;
    if (when !== 'after') sessionStore.updateSession(snapshot);
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    noteFinalOutputReceipt(ds, current, { text: 'visible' });
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    if (when === 'after') sessionStore.updateSession(sessionStore.getSessionFresh(id)!);
    sessionStore.updateSessionTag(id, tag => tag);
    if (when === 'after') sessionStore.updateSession(snapshot);
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual([undefined, undefined]);
  });

  it('does not revive the held reply on re-entry into an existing shadow lane', () => {
    const source = sessionStore.createSession('oc_parent', 'om_source', 'principal', 'group', 'thread');
    Object.assign(source, { larkAppId: APP, ownerUnionId: 'on_source', ownerOpenId: 'ou_source', workingDir: config.session.dataDir });
    sessionStore.updateSession(source);
    expect(sessionStore.ensurePrincipalLaneSource({ sourceSessionId: source.sessionId,
      caller: { senderType: 'user', kind: 'union', unionId: 'on_source' } }).status).toBe('ready');
    const enter = () => sessionStore.ensureShadowPrincipalLane({ sourceSessionId: source.sessionId,
      identity: { larkAppId: APP, unionId: 'on_b', openId: 'ou_b' } });
    const lane = enter();
    if (lane.status !== 'ready') throw new Error(lane.status);
    ds.session = lane.session;
    holdReply();
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    expect(enter()).toMatchObject({ status: 'ready', created: false });
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual([undefined, undefined]);
  });

  it('ignores a delayed blocker sent before the held reply', () => {
    const sentAt = Date.now() - 1000;
    vi.setSystemTime(Date.now() + 30_000);
    expect(noteTurnBlockedAndSettle(ds, 'om_older', 'om_old_block', sentAt)).toBe(true);
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual(['om_turn', 'om_turn']);
  });

  it.each(['result', 'human', 'late result', 'late human'])('does not revive a blocked reply after %s resolution', resolution => {
    const at = Date.now() + (resolution.startsWith('late') ? -10 : 10);
    vi.setSystemTime(Date.now() + 20);
    expect(noteTurnBlockedAndSettle(ds, 'om_turn', 'om_block', at)).toBe(true);
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    if (resolution.endsWith('human')) {
      expect(noteHumanTurnBlockResolved(ds, 'om_followup', Date.now(), 'om_turn')).toBe(true);
    } else {
      noteExplicitTaskReceipt(ds, { turnId: 'om_turn', taskDelivery: 'result',
        responseKind: 'auxiliary', messageId: 'om_result', sentAtMs: Date.now() });
    }
    expect(isTurnBlocked(ds, 'om_turn')).toBe(false);
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual([undefined, undefined]);
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBeUndefined();
  });

  it.each([-10, 0])('does not revive the held reply when recovering its blocker at offset %i and result from markers', offset => {
    const dir = join(config.session.dataDir, 'turn-sends');
    mkdirSync(dir, { recursive: true });
    const session = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const marker = { turnId: 'om_turn', deliveryKind: 'current_session_send', responseKind: 'auxiliary' };
    writeFileSync(join(dir, `${session.sessionId}.jsonl`), [
      JSON.stringify({ ...marker, messageId: 'om_block', taskDelivery: 'blocked', sentAtMs: Date.now() + offset }),
      JSON.stringify({ ...marker, messageId: 'om_result', taskDelivery: 'result', sentAtMs: Date.now() + 1 }),
    ].join('\n'));
    expect(recoverTurnDeliveryBlocksFromMarkers(session, config.session.dataDir)).toBe(true);
    expect(session.turnDeliveryBlocks?.om_turn?.resolvedBy).toBe('om_result');
    sessionStore.updateSession(session);
    expect(restoredOwner()).toBeUndefined();
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBeUndefined();
  });

  it.each(['get', 'write'] as const)('recovers a takeover when SQLite fails to load on %s', async stage => {
    sessionStore.init(APP);
    sessionStore.__testOnly_setSqliteUnavailable(true);
    try {
      if (stage === 'get') {
        await worker.listeners('message')[0]({ type: 'direct_submit_started', directSubmitId: 'offline' });
      } else {
        retireSilentNextStep(ds.session);
        expect(() => sessionStore.updateSession(ds.session)).toThrow();
      }
      expect(currentNextStepTurnId(ds)).toBeUndefined();
    } finally {
      sessionStore.__testOnly_setSqliteUnavailable(false);
      sessionStore.init(APP);
    }
    expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBeUndefined();
  });

  it('keeps the takeover when a stale snapshot also fails to load before restart', async () => {
    const stale = sessionStore.getSessionFresh(ds.session.sessionId)!;
    retireSilentNextStep(stale, 'om_older');
    sessionStore.init(APP);
    sessionStore.__testOnly_setSqliteUnavailable(true);
    try {
      await worker.listeners('message')[0]({ type: 'direct_submit_started', directSubmitId: 'offline' });
      expect(() => sessionStore.updateSession(stale)).toThrow();
    } finally {
      sessionStore.__testOnly_setSqliteUnavailable(false);
      sessionStore.init(APP);
    }
    const recovered = sessionStore.getOwnedSession(ds.session.sessionId)!;
    expect(restoredOwner(recovered)).toBeUndefined();
    expect(recovered.nextStepRevocations?.replyIds).toContain('om_older');
  });

  it('keeps a revocation through another failed session write before storage recovers', () => {
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
    noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
    expect(() => sessionStore.updateSession(ds.session)).toThrow('offline');
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    sessionStore.updateSession(ds.session);
    expect(restoredOwner()).toBeUndefined();
  });

  it.each(['direct_submit_started', 'screen_update', 'terminal_input'] as const)('rejects takeover via %s before the first fire even after restart', async type => {
    delete ds.session.silentScheduleNextStep;
    delete ds.session.scheduledRun;
    ds.session.lastCliInputTurnId = ds.currentTurnId = ds.lastTurnTerminalTurnId = 'om_turn';
    ds.lastTurnTerminalStatus = 'completed';
    sessionStore.updateSession(ds.session);
    expect(currentNextStepTurnId(ds)).toBe('om_turn');
    vi.setSystemTime(Date.now() + 5000);
    if (type === 'screen_update') await screenUpdate('working', undefined, { directSubmit: true, turnId: undefined });
    else await worker.listeners('message')[0]({ type, directSubmitId: 'submit', at: Date.now(), submitted: true });
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBeUndefined();
  });

  it.each(['terminal_input', 'direct_submit_started', 'screen_update'] as const)(
    'keeps a newer reply when the first observation of %s arrives late', async type => {
      const at = Date.now();
      vi.setSystemTime(at + 5000);
      holdReply('om_new', '2');
      const submit = { directSubmitId: 'unseen', at };
      if (type === 'screen_update') await screenUpdate('working', undefined, { ...submit, directSubmit: true, turnId: undefined });
      else await worker.listeners('message')[0]({ type, ...submit, submitted: true });
      expect(currentNextStepTurnId(ds)).toBe('om_new');
      sessionStore.init(APP);
      expect(restoredOwner(sessionStore.getOwnedSession(ds.session.sessionId)!)).toBe('om_new');
    },
  );

  it('keeps an ordinary reply when an earlier terminal input arrives before the first fire', async () => {
    delete ds.session.silentScheduleNextStep;
    delete ds.session.scheduledRun;
    ds.session.lastCliInputTurnId = ds.currentTurnId = 'om_turn';
    sessionStore.updateSession(ds.session);
    await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true, at: Date.now() - 5000 });
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual(['om_turn', 'om_turn']);
  });

  it.each([-1, 0])('checks a hook at offset %i ms before the new reply settles', async offset => {
    const startedAt = Date.now();
    noteReplyCardTurnOwner(ds, 'om_retry');
    await worker.listeners('message')[0]({ type: 'direct_submit_started', at: startedAt + offset, directSubmitId: 'retry' });
    ds.session.lastCliInputTurnId = ds.currentReplyTarget!.turnId = 'om_retry';
    ds.session.lastTurn = { turnId: 'om_retry', outcome: 'delivered', startedAt, at: startedAt + 1 };
    sessionStore.updateSession(ds.session);
    const expected = offset < 0 ? 'om_retry' : undefined;
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual([expected, expected]);
  });

  it.each(['turn', 'submission'])('ignores a late direct-submit frame identified by its %s', async source => {
    await worker.listeners('message')[0]({ type: 'direct_submit_started', directSubmitId: 'old' });
    vi.setSystemTime(Date.now() + 1000);
    holdReply('om_new', '2');
    await screenUpdate('working', undefined, { directSubmit: true,
      ...(source === 'turn' ? { turnId: 'om_turn' } : { turnId: undefined, directSubmitId: 'old' }) });
    expect([currentNextStepTurnId(ds), restoredOwner()]).toEqual(['om_new', 'om_new']);
  });

  it.each(['successful', 'failed'])('does not restore a stale snapshot after two %s revocations', async mode => {
    const id = ds.session.sessionId;
    const stale = sessionStore.getSessionFresh(id)!;
    for (const run of ['1', '2']) {
      if (run === '2') {
        vi.setSystemTime(Date.now() + 1000);
        holdReply('om_new', run);
      }
      if (mode === 'failed') sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('offline'); });
      noteFinalOutputReceipt(ds, `schedule:poll:${run}`, { text: 'visible' });
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      expect(currentNextStepTurnId(ds)).toBeUndefined();
    }
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(id)!)).toBeUndefined();
    sessionStore.updateSession(stale);
    expect(restoredOwner()).toBeUndefined();
    sessionStore.init(APP);
    expect(restoredOwner(sessionStore.getOwnedSession(id)!)).toBeUndefined();
  });

  it.each(['direct_submit_started', 'screen_update'] as const)('recognizes a direct submit via %s alone', async type => {
    if (type === 'screen_update') await screenUpdate('working', undefined, { directSubmit: true, turnId: undefined });
    else await worker.listeners('message')[0]({ type, directSubmitId: 'submit' });
    expect(restoredOwner()).toBeUndefined();
  });

  it('recovers only a current-session final marker when the receipt write was lost', () => {
    const dir = join(config.session.dataDir, 'turn-sends');
    mkdirSync(dir, { recursive: true });
    const session = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const path = join(dir, `${session.sessionId}.jsonl`);
    const marker = { turnId, messageId: 'om_visible', responseKind: 'final', sentAtMs: Date.now() };
    writeFileSync(path, JSON.stringify({ ...marker, deliveryKind: 'detoured_send' }));
    expect(recoverTurnDeliveryBlocksFromMarkers(session, config.session.dataDir)).toBe(false);
    writeFileSync(path, JSON.stringify({ ...marker, deliveryKind: 'current_session_send' }));
    expect(recoverTurnDeliveryBlocksFromMarkers(session, config.session.dataDir)).toBe(true);
    sessionStore.updateSession(session);
    expect(restoredOwner()).toBeUndefined();
  });

  it.each(['terminal only', 'both', 'cancelled', 'direct input'])('persists revocation after SQLite rollback (%s)', async mode => {
    const fail = () => { throw new Error('injected write failure'); };
    if (mode !== 'terminal only') sessionStore.__testOnly_setBeforeRowPersist(fail);
    if (mode === 'direct input') {
      await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true, at: Date.now() });
    } else {
      const status = mode === 'cancelled' ? 'cancelled' : 'completed';
      if (status === 'completed') noteFinalOutputReceipt(ds, turnId, { text: 'visible' });
      sessionStore.__testOnly_setBeforeRowPersist(fail);
      expect(await recordTurnOutcome(ds, { turnId, status },
        { recoveryHandled: false, isFinalDelivered: () => status === 'completed' })).toBeUndefined();
    }
    expect(currentNextStepTurnId(ds)).toBeUndefined();
    if (mode === 'terminal only') expect(restoredOwner()).toBeUndefined();
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    sessionStore.updateSession(ds.session);
    expect(restoredOwner()).toBeUndefined();
  });
});

describe('activeTurnSilentSchedule projection and SSE updates', () => {
  it('publishes activeTurnSilentSchedule on dashboard row and SSE transitions', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      await screenUpdate('idle');
      patches.length = 0;

      armSilentScheduledTurn(ds, 'schedule:poll:1');
      ds.currentTurnId = 'schedule:poll:1';
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:1' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      expect(patches.at(-1)).toMatchObject({ status: 'working', activeTurnSilentSchedule: true });

      // A human turn takes over while status stays working → patch flips false immediately.
      ds.currentTurnId = 'om_human_next';
      await screenUpdate('working', undefined, { turnId: 'om_human_next' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toMatchObject({ activeTurnSilentSchedule: false });

      // Settling back to idle clears lastScreenTurnId and keeps flag absent.
      await screenUpdate('idle', undefined, { turnId: 'om_human_next' });
      expect(ds.lastScreenTurnId).toBeUndefined();
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toMatchObject({ status: 'idle', activeTurnSilentSchedule: false });
    } finally {
      unsubscribe();
    }
  });

  it('recognizes shared-session silent schedule after finished human turn and clears on Web Terminal direct submit or terminated turn frame', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      // Previous human turn finished; ds.currentTurnId still holds the old human ID.
      ds.currentTurnId = 'om_human_prev';
      noteNonSilentTurnActivity(ds);
      await screenUpdate('idle', undefined, { turnId: 'om_human_prev' });
      patches.length = 0;

      // Silent schedule fires on shared session without modifying ds.currentTurnId.
      armSilentScheduledTurn(ds, 'schedule:poll:2');
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:2' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      expect(patches.at(-1)).toMatchObject({ status: 'working', activeTurnSilentSchedule: true });

      // Silent schedule terminates, then a user submits directly in Web Terminal.
      ds.lastTurnTerminalTurnId = 'schedule:poll:2';
      ds.lastTurnTerminalStatus = 'completed';
      await worker.listeners('message')[0]({ type: 'terminal_input', submitted: true });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toMatchObject({ activeTurnSilentSchedule: false });

      // Direct-submit busy frame (no turnId) and stale frame naming terminated schedule must stay non-silent.
      await screenUpdate('working', undefined, { turnId: undefined, directSubmit: true });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();

      await screenUpdate('working', undefined, { turnId: 'schedule:poll:2' });
      expect(ds.lastScreenTurnId).toBeUndefined();
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('flips activeTurnSilentSchedule false immediately when sendWorkerInput admits a non-silent retry without touching ds.currentTurnId', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      (worker as any).send.mockReturnValue(true);
      await screenUpdate('idle');
      patches.length = 0;

      armSilentScheduledTurn(ds, 'schedule:poll:retry');
      expect(sendWorkerInput(ds, { content: 'silent poll' }, 'schedule:poll:retry')).toBe(true);
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:retry' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      expect(patches.at(-1)).toMatchObject({ status: 'working', activeTurnSilentSchedule: true });
      patches.length = 0;

      // Mirror retry_turn / retry_last_task / decision-board non-silent injection:
      // sendWorkerInput admits a new non-silent turnId without updating ds.currentTurnId.
      const accepted = sendWorkerInput(ds, { content: 'human retry' }, 'retry-human-1');
      expect(accepted).toBe(true);
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toEqual({ activeTurnSilentSchedule: false });

      // A lagging or type-ahead folded frame still naming the old silent turnId must stay non-silent.
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:retry' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('flips activeTurnSilentSchedule false on a directSubmit working frame even without a preceding terminal_input', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      await screenUpdate('idle');
      patches.length = 0;

      armSilentScheduledTurn(ds, 'schedule:poll:direct');
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:direct' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      patches.length = 0;

      // Direct-submit busy frame arrives WITHOUT any prior terminal_input IPC.
      await screenUpdate('working', undefined, { turnId: undefined, directSubmit: true });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toMatchObject({ activeTurnSilentSchedule: false });

      // Subsequent lagging frame naming the old silent turnId stays non-silent.
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:direct' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('clears activeTurnSilentSchedule and publishes SSE false when turn_terminal lands for the silent turn', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      await screenUpdate('idle');
      patches.length = 0;

      armSilentScheduledTurn(ds, 'schedule:poll:terminal');
      await screenUpdate('working', undefined, { turnId: 'schedule:poll:terminal' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      patches.length = 0;

      // Exact turn_terminal arrives before any idle screen_update.
      await worker.listeners('message')[0]({
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: 'schedule:poll:terminal',
        status: 'completed',
      });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(patches.at(-1)).toEqual({ activeTurnSilentSchedule: false });
    } finally {
      unsubscribe();
    }
  });

  it('clears activeTurnSilentSchedule and backgroundTaskCount on worker exit in both row and SSE patch', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      await screenUpdate('idle');
      patches.length = 0;

      armSilentScheduledTurn(ds, 'schedule:poll:exit');
      await screenUpdate('working', 2, { turnId: 'schedule:poll:exit' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false })).toMatchObject({
        activeTurnSilentSchedule: true,
        backgroundTaskCount: 2,
      });
      patches.length = 0;

      worker.killed = true;
      worker.emit('exit', 1, null);
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBeUndefined();
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).backgroundTaskCount).toBeUndefined();
      const mergedPatch = Object.assign({}, ...patches);
      expect(mergedPatch).toMatchObject({
        status: 'dormant',
        webPort: null,
        workerPid: null,
        backgroundTaskCount: null,
        activeTurnSilentSchedule: false,
      });
    } finally {
      unsubscribe();
    }
  });

  it('clears stale projections during process-only retirement instead of waiting for the later exit event', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const unsubscribe = dashboardEventBus.subscribe(ev => {
      if (ev.type === 'session.update' && ev.body.sessionId === ds.session.sessionId) {
        patches.push(ev.body.patch);
      }
    });
    try {
      armSilentScheduledTurn(ds, 'schedule:poll:process-retire');
      await screenUpdate('working', 2, { turnId: 'schedule:poll:process-retire' });
      expect(composeRowFromActive(ds, { includeTokenUsage: false }).activeTurnSilentSchedule).toBe(true);
      expect(ds.backgroundTaskCount).toBe(2);
      const publishMissing = vi.fn();
      const requiredKey = 'om_required_retire\0' + 3;
      ds.requiredReplyCotHolds = new Map([[requiredKey, {
        turnId: 'om_required_retire', dispatchAttempt: 3, finishStatus: 'failed',
        replyPending: false, backgroundPending: true,
      }]]);
      ds.pendingRequiredReplyMissingReceipts = new Map([[requiredKey, {
        turnId: 'om_required_retire', dispatchAttempt: 3, publish: publishMissing,
      }]]);
      patches.length = 0;

      // The mocked worker never emits `exit`, matching the race where the
      // synchronous ds.worker=null would otherwise suppress all exit cleanup.
      retireWorkerProcessOnly(ds, 'process-retire-regression');

      expect(composeRowFromActive(ds, { includeTokenUsage: false }).backgroundTaskCount).toBeUndefined();
      expect(ds.requiredReplyCotHolds).toBeUndefined();
      expect(ds.pendingRequiredReplyMissingReceipts).toBeUndefined();
      expect(publishMissing).toHaveBeenCalledOnce();
      expect(patches.at(-1)).toEqual({
        status: 'dormant', activeTurnSilentSchedule: false, backgroundTaskCount: null, backgroundOnly: null,
      });
    } finally {
      unsubscribe();
    }
  });
});
