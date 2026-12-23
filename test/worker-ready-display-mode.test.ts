import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { handleCotThinkingUpdate, abortCotMessage } from '../src/im/lark/cot-message.js';
import { armTriggerStreamingCard } from '../src/core/trigger-streaming-card.js';
/**
 * Verifies that the `case 'ready'` handler in worker-pool.ts sends
 * `set_display_mode` to the worker after POSTing a new streaming card.
 *
 * Regression test for: worker 重启走 POST 路径时未补发 set_display_mode，
 * 导致截图循环静默失效。
 *
 * Scenarios:
 *   1. POST path + displayMode='screenshot' → worker.send called
 *   2. POST path + displayMode='hidden' → worker.send NOT called
 *   3. PATCH path + displayMode='screenshot' → worker.send called (symmetry)
 *   4. silent recovery + displayMode='screenshot' → worker.send called without card IO
 *
 * Run:  pnpm vitest run test/worker-ready-display-mode.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

// ─── Mocks ─────────────────────────────────────────────────────────────────

const cotRequest = vi.fn();
const updateMessageMock = vi.fn(async () => {});
const deleteMessageMock = vi.fn(async () => {});
const pinMessageMock = vi.fn(async (larkAppId: string, messageId: string) => ({
  messageId, operatorId: larkAppId, operatorIdType: 'app_id',
}));
const unpinMessageMock = vi.fn(async () => true);
const listChatPinsMock = vi.fn(async () => []);
const { loggerInfoMock } = vi.hoisted(() => ({ loggerInfoMock: vi.fn() }));
const sameAppPin = (messageId: string) => ({
  messageId, operatorId: 'app_test', operatorIdType: 'app_id',
});

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  class MessageUpdateExpiredError extends Error {}
  return {
    updateMessage: (...args: any[]) => updateMessageMock(...args),
    deleteMessage: (...args: any[]) => deleteMessageMock(...args),
    pinMessage: (...args: any[]) => pinMessageMock(...args),
    unpinMessage: (...args: any[]) => unpinMessageMock(...args),
    listChatPins: (...args: any[]) => listChatPinsMock(...args),
    MessageWithdrawnError,
    MessageUpdateExpiredError,
  };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn((...args: any[]) => JSON.stringify({
    type: 'streaming',
    readUrl: args[2],
    status: args[5],
    imageKey: args[9] ?? null,
    localCliReady: args[15] === true,
    // Signature tail after the master merge: 15 localCliReady, 16 usage,
    // 17 runtimeDisplayName, 18 serviceTierBadge.
    serviceTierBadge: args[18],
  })),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  normalizeUsageDisplay: vi.fn(() => 'off'),
  getBotClient: vi.fn(() => ({ request: cotRequest })),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', () => ({
  prepareFollowUpReforkInput: (_ds: unknown, input: unknown) => input,
  persistStreamCardState: vi.fn(),
  ensureSessionWhiteboard: vi.fn(),
  rememberLastCliInput: vi.fn(),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: undefined })),
}));

vi.mock('../src/skills/installer.js', () => ({
  ensureSkills: vi.fn(),
}));

vi.mock('../src/adapters/cli/registry.js', () => ({
  createCliAdapterSync: vi.fn(),
}));

vi.mock('../src/services/local-cli-opener.js', () => ({
  isLocalCliOpenEnabled: vi.fn(() => true),
  isLocalCliOpenReady: vi.fn((ds: DaemonSession, opts?: { cliId?: string }) => {
    if (!ds.adoptedFrom && !ds.session.adoptedFrom && (ds.session.backendType === 'tmux' || ds.session.backendType === 'herdr')) {
      return true;
    }
    const cliId = opts?.cliId ?? ds.session.cliId;
    if (cliId === 'oh-my-pi') return true;
    return !!(ds.adoptedFrom?.sessionId ?? ds.session.adoptedFrom?.sessionId ?? ds.session.cliSessionId);
  }),
}));

vi.mock('../src/adapters/cli/claude-code.js', () => ({
  claudeJsonlPathForSession: vi.fn(),
}));

vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class {},
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: loggerInfoMock, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

// ─── Imports under test ────────────────────────────────────────────────────

import {
  CARD_POSTING_SENTINEL,
  readableTerminalUrlFor,
  liveReadableTerminalUrlFor,
  initWorkerPool,
  postTurnStartingCard,
  postFreshStreamingCard,
  __testOnly_setupWorkerHandlers,
  __testOnly_waitForPinStreamingCardIdle,
  setActiveSessionsRegistry,
  managedAuxUiSuppressedFor,
  commitCaptureIdentity,
  displayableStreamingCardImageKey,
  canExpectFreshStreamingScreenshot,
  hasCurrentDurableRawInputDispatch,
  hasCurrentDurableRawInputPreparation,
  buildStreamingCardJson,
} from '../src/core/worker-pool.js';
import { MessageWithdrawnError } from '../src/im/lark/client.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { activeSessionKey, sessionAnchorId, sessionKey, type DaemonSession } from '../src/core/types.js';
import { getBot } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { applyHandoffCardEvent } from '../src/core/handoff-card-lifecycle.js';
import { resetTerminalProxy, setTerminalProxyPort } from '../src/core/terminal-url.js';
import { beginReplyTargetTurn, REPLY_TARGETS_MAX } from '../src/core/reply-target.js';
import { logger } from '../src/utils/logger.js';

const getBotMock = getBot as ReturnType<typeof vi.fn>;

// ─── Helpers ───────────────────────────────────────────────────────────────

function makeFakeWorker() {
  const w = new EventEmitter() as any;
  w.killed = false;
  w.send = vi.fn();
  w.kill = vi.fn();
  w.pid = 12345;
  w.stdout = new EventEmitter();
  w.stderr = new EventEmitter();
  return w;
}

function makeDs(overrides?: Partial<DaemonSession>): DaemonSession {
  return {
    session: {
      sessionId: 'sid-ready-test',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 'Test Session',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
    },
    worker: makeFakeWorker(),
    workerPort: null,
    workerToken: null,
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    displayMode: 'hidden',
    streamCardNonce: undefined,
    lastScreenContent: '',
    lastScreenStatus: 'working',
    currentTurnTitle: 'Test task',
    ...overrides,
  } as DaemonSession;
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

async function primaryEffectsBarrier(): Promise<void> {
  await flush();
}

async function deferredAndIdleBarrier(): Promise<void> {
  await __testOnly_waitForPinStreamingCardIdle();
  await flush();
}

function activate(ds: DaemonSession): void {
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
}

function setupActiveWorkerHandlers(ds: DaemonSession, worker: any): void {
  activate(ds);
  __testOnly_setupWorkerHandlers(ds, worker);
}

// ─── Tests ─────────────────────────────────────────────────────────────────

import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';

// The local-address cases in this file are for bots that turned on
// BotConfig.hideLocalAddresses (default off; the off path is covered in
// test/local-address-egress.test.ts). The registry is mocked here, so the
// switch is answered directly.
setHideLocalAddressesResolver(() => true);

describe('Worker ready: set_display_mode re-sync', () => {
  let sessionReplyMock: ReturnType<typeof vi.fn>;
  let closeSessionMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    pinMessageMock.mockImplementation(async (larkAppId: string, messageId: string) => ({
      messageId, operatorId: larkAppId, operatorIdType: 'app_id',
    }));
    unpinMessageMock.mockResolvedValue(true);
    listChatPinsMock.mockReset();
    listChatPinsMock.mockResolvedValue([]);
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    sessionReplyMock = vi.fn(async () => 'om_new_card');
    closeSessionMock = vi.fn();
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: closeSessionMock,
    });
    setActiveSessionsRegistry(new Map());
  });

  it('keeps session-level proxy recovery links out of live streaming cards without a live worker', () => {
    setTerminalProxyPort(8800);
    try {
      const ds = makeDs({
        worker: null as any,
        workerReady: undefined,
        workerPort: null,
        streamCardId: 'om_live_card',
        session: {
          ...makeDs().session,
          backendType: 'tmux',
          webPort: 52842,
        },
      });

      expect(readableTerminalUrlFor(ds)).toContain('/s/sid-ready-test');
      expect(liveReadableTerminalUrlFor(ds)).toBe('');
      expect(JSON.parse(buildStreamingCardJson(ds, 'working')).readUrl).toBe('');
    } finally {
      resetTerminalProxy();
    }
  });

  it('renders the terminal keys through live card rebuilds after opening the panel', async () => {
    const actual = await vi.importActual<typeof import('../src/im/lark/card-builder.js')>('../src/im/lark/card-builder.js');
    await vi.mocked(buildStreamingCard).withImplementation(actual.buildStreamingCard, async () => {
      const ds = makeDs({ displayMode: 'screenshot', keysPanelOpen: true });
      const keysIn = (card: any) => card.elements
        .filter((element: any) => element.tag === 'column_set')
        .flatMap((row: any) => row.columns.flatMap((column: any) => column.elements))
        .filter((button: any) => button.value?.action === 'term_action')
        .map((button: any) => button.value.key);

      expect(keysIn(JSON.parse(buildStreamingCardJson(ds, 'working')))).toEqual([
        'esc', 'ctrlc', 'tab', 'space', 'enter', 'left', 'up', 'down', 'right',
        'half_page_up', 'half_page_down',
      ]);
      ds.keysPanelOpen = false;
      expect(keysIn(JSON.parse(buildStreamingCardJson(ds, 'working')))).toEqual([]);
    });
  });

  it('keeps the Web Terminal button on live streaming cards when the current worker owns a terminal', () => {
    setTerminalProxyPort(8800);
    try {
      const ds = makeDs({
        worker: makeFakeWorker(),
        workerReady: true,
        workerPort: 9999,
        workerViewToken: 'view_live'.padEnd(43, '0'),
        workerCardViewToken: 'card_live'.padEnd(43, '0'),
        streamCardId: 'om_live_card',
        session: {
          ...makeDs().session,
          backendType: 'tmux',
          webPort: 9999,
        },
      });

      const liveUrl = liveReadableTerminalUrlFor(ds);
      expect(liveUrl).toContain('/s/sid-ready-test');
      expect(liveUrl).toContain('viewToken=card_live');
      expect(JSON.parse(buildStreamingCardJson(ds, 'working')).readUrl).toBe(liveUrl);
    } finally {
      resetTerminalProxy();
    }
  });

  it.each([
    ['keeps', 'view_cap'.padEnd(43, '0')],
    ['omits', null],
  ] as const)('%s the direct-port terminal button by whether the worker reported a read capability', (verdict, token) => {
    const ds = makeDs({
      worker: makeFakeWorker(), workerReady: true, workerPort: 9999, workerViewToken: token,
      session: { ...makeDs().session, backendType: 'tmux', webPort: 9999 },
    });
    for (const url of [readableTerminalUrlFor(ds), liveReadableTerminalUrlFor(ds)]) {
      expect(url).toBe(verdict === 'keeps' ? `http://localhost:9999?viewToken=${token}` : '');
    }
  });

  it.each([
    { name: 'diagnostic parking', crashDiagnosticParked: true },
    { name: 'CLI restart', crashDiagnosticParked: false },
  ])('keeps the terminal server available during $name without a ready CLI', ({ crashDiagnosticParked }) => {
    setTerminalProxyPort(8800);
    try {
      const ds = makeDs({ worker: makeFakeWorker(), workerReady: false, workerPort: 9999, crashDiagnosticParked });
      expect(liveReadableTerminalUrlFor(ds)).toContain('/s/sid-ready-test');
      expect(JSON.parse(buildStreamingCardJson(ds, 'idle')).readUrl).toContain('/s/sid-ready-test');
    } finally {
      resetTerminalProxy();
    }
  });

  it.each([
    { name: 'missing worker', workerState: 'missing', backendType: 'tmux' },
    { name: 'killed worker', workerState: 'killed', backendType: 'tmux' },
    { name: 'backend without Web Terminal', workerState: 'alive', backendType: 'zmx' },
  ] as const)('hides stale ports from live cards with a $name', ({ workerState, backendType }) => {
    setTerminalProxyPort(8800);
    try {
      const worker = workerState === 'missing' ? null : makeFakeWorker();
      if (workerState === 'killed') worker.killed = true;
      const ds = makeDs({ worker, workerReady: true, workerPort: 9999,
        session: { ...makeDs().session, backendType, webPort: 9999 } });
      expect(liveReadableTerminalUrlFor(ds)).toBe('');
      expect(JSON.parse(buildStreamingCardJson(ds, 'working')).readUrl).toBe('');
    } finally {
      resetTerminalProxy();
    }
  });

  it('removes the terminal from an adopted session freeze when its worker exits', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, workerPort: 9999, streamCardId: 'om_adopt_card',
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'traex', cwd: '/tmp' } });
    activate(ds);
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'claude_exit', code: 0, signal: null });
    await flush();
    const card = JSON.parse(updateMessageMock.mock.calls.at(-1)![2]);
    expect(card).toMatchObject({ status: 'idle', readUrl: '' });
    expect(worker.send).toHaveBeenCalledWith({ type: 'close' });
  });

  it.each(['ready', 'screen_update', 'fallback'].flatMap(source => ['publish', 'stop', 'replace'].map(outcome => ({ source, outcome }))))(
    '$source registers the actual first card POST before CoT publication ($outcome)', async ({ source, outcome }) => {
      getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', cliId: 'claude-code', cotEnabled: true } });
      cotRequest.mockReset().mockImplementation(async () => ({ code: 0, data: { cot_id: 'cot_order', message_id: 'om_cot_order' } }));
      let release!: (id: string) => void;
      const post = new Promise<string>(resolve => { release = resolve; });
      sessionReplyMock.mockImplementation(() => post);
      if (source === 'fallback') sessionReplyMock.mockRejectedValueOnce(new Error('streaming POST failed'));
      const worker = makeFakeWorker();
      const ds = makeDs({ worker, workerReady: source === 'screen_update', workerPort: 9999,
        streamCardPending: true, streamCardPendingTurnId: 'om_turn_1' });
      setupActiveWorkerHandlers(ds, worker);
      worker.emit('message', source === 'screen_update'
        ? { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_turn_1' }
        : { type: 'ready', port: 9999, token: 'tok', turnId: 'om_turn_1' });
      await flush();
      expect(sessionReplyMock).toHaveBeenCalledTimes(source === 'fallback' ? 2 : 1);
      expect(handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn_1', entries: [{ kind: 'thinking', text: 'thinking after first card' }] })).toBe(true);
      await flush();
      expect(cotRequest).not.toHaveBeenCalled();
      if (outcome === 'stop') abortCotMessage(ds, 'om_turn_1');
      if (outcome === 'replace') handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn_2', entries: [{ kind: 'thinking', text: 'new turn only' }] });
      release('om_starting');
      await flush(); await flush();
      expect(cotRequest.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(outcome === 'stop' ? 0 : 1);
      if (outcome === 'replace') {
        expect(JSON.stringify(cotRequest.mock.calls)).toContain('new turn only');
        expect(JSON.stringify(cotRequest.mock.calls)).not.toContain('thinking after first card');
      }
      abortCotMessage(ds, outcome === 'replace' ? 'om_turn_2' : 'om_turn_1');
      await flush();
    },
  );

  it.each([0, 1])('waits for both visible hot-start cards when POST %s finishes first', async first => {
    const previousDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'hot-card-order-'));
    config.session.dataDir = dataDir;
    const releases: Array<() => void> = [];
    const ds = makeDs({ workerReady: true, workerPort: 9999, cotForced: true, streamCardPending: true, streamCardPendingTurnId: 'om_hot' });
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', cliId: 'claude-code', cotEnabled: true, replyCardMode: 'unified' } });
    cotRequest.mockReset().mockImplementation(async () => ({ code: 0, data: { cot_id: 'cot_hot', message_id: 'om_cot_hot' } }));
    sessionReplyMock.mockImplementation(() => new Promise<string>(resolve => {
      const id = `om_hot_card_${releases.length}`; releases.push(() => resolve(id));
    }));
    activate(ds);
    try {
      const post = postTurnStartingCard(ds, sessionReplyMock, 'om_hot');
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_hot', entries: [{ kind: 'thinking', text: 'after both cards' }] });
      await flush(); expect(cotRequest).not.toHaveBeenCalled();
      releases[first](); await flush();
      expect(cotRequest).not.toHaveBeenCalled();
      releases[1 - first](); await post;
      await flush(); await flush();
      expect(cotRequest.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
      abortCotMessage(ds, 'om_hot'); await flush();
    } finally {
      releases.forEach(release => release());
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not let a stale ready Pin continuation recall the successor frozen cards', async () => {
    let resolvePin!: (value: ReturnType<typeof sameAppPin>) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardPendingTurnId: 'om_turn_1',
      streamCardId: undefined,
      frozenCards: new Map([[
        'old', { messageId: 'om_frozen_predecessor', content: '', title: '', displayMode: 'hidden', replyTargetKey: 'thread:om_root' },
      ]]),
      worker: fakeWorker,
    });
    activate(ds);
    listChatPinsMock.mockResolvedValue([sameAppPin('om_new_card')]);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc', turnId: 'om_turn_1' });
    await primaryEffectsBarrier();
    expect(ds.streamCardId).toBe('om_new_card');
    expect(pinMessageMock).toHaveBeenCalledWith('app_test', 'om_new_card');
    expect(deleteMessageMock.mock.calls.map(call => call.slice(0, 2))).toContainEqual(['app_test', 'om_frozen_predecessor']);

    // A successor wins while the older Pin is still in flight. Primary recall
    // already happened; the old continuation may only compensate its own Pin.
    ds.streamCardId = 'om_successor';
    resolvePin(sameAppPin('om_new_card'));
    await deferredAndIdleBarrier();

    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(ds.frozenCards?.has('old')).toBe(false);
    expect(unpinMessageMock).toHaveBeenCalledWith('app_test', 'om_new_card');
  });

  it('does not let a stale persisted-card reuse recall or overwrite the successor', async () => {
    let resolvePin!: (value: ReturnType<typeof sameAppPin>) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      streamCardId: 'om_restored_card',
      streamCardPending: false,
      frozenCards: new Map([['old', {
        messageId: 'om_frozen_predecessor', content: '', title: '', displayMode: 'hidden', replyTargetKey: 'thread:om_root',
      }]]),
    });
    activate(ds);
    listChatPinsMock.mockResolvedValue([sameAppPin('om_restored_card')]);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await primaryEffectsBarrier();
    expect(updateMessageMock).toHaveBeenCalledWith('app_test', 'om_restored_card', expect.any(String), { beforeWrite: expect.any(Function) });
    expect(pinMessageMock).toHaveBeenCalledWith('app_test', 'om_restored_card');
    expect(deleteMessageMock.mock.calls.map(call => call.slice(0, 2))).toContainEqual(['app_test', 'om_frozen_predecessor']);

    ds.streamCardId = 'om_successor';
    resolvePin(sameAppPin('om_restored_card'));
    await deferredAndIdleBarrier();

    expect(ds.streamCardId).toBe('om_successor');
    expect(ds.frozenCards?.has('old')).toBe(false);
    expect(unpinMessageMock).toHaveBeenCalledWith('app_test', 'om_restored_card');
  });

  it('leaves a successor intact when a stale persisted-card restore PATCH rejects', async () => {
    let rejectRestore!: (error: Error) => void;
    updateMessageMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectRestore = reject;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      streamCardId: 'om_restored_card',
      streamCardPending: false,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(updateMessageMock).toHaveBeenCalledWith('app_test', 'om_restored_card', expect.any(String), { beforeWrite: expect.any(Function) });

    ds.streamCardId = 'om_successor';
    rejectRestore(new Error('restored card rejected'));
    await flush();
    await flush();

    expect(ds.streamCardId).toBe('om_successor');
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('schedules the successor after a turn-start Pin loses ownership', async () => {
    let resolvePin!: (value: ReturnType<typeof sameAppPin>) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const ds = makeDs({ worker: makeFakeWorker(), workerReady: true, streamCardPending: true, streamCardPendingTurnId: 'om_turn_old', streamCardId: undefined });
    activate(ds);
    const oldPost = postTurnStartingCard(ds, sessionReplyMock, 'om_turn_old');
    await flush();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    await expect(oldPost).resolves.toBe(true);

    ds.streamCardTurnGeneration = 1;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_successor';
    ds.streamCardId = undefined;
    await expect(postTurnStartingCard(ds, sessionReplyMock, 'om_turn_successor')).resolves.toBe(true);

    expect(sessionReplyMock).toHaveBeenCalledTimes(2);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
    await vi.waitFor(() => expect(pinMessageMock).toHaveBeenCalled());
    resolvePin(sameAppPin('om_new_card'));
    await __testOnly_waitForPinStreamingCardIdle();
  });

  it('schedules the successor after a worker-ready Pin loses ownership', async () => {
    let resolvePin!: (value: ReturnType<typeof sameAppPin>) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ worker: fakeWorker, streamCardPending: true, streamCardPendingTurnId: 'om_turn_old', streamCardId: undefined });
    activate(ds);
    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc', turnId: 'om_turn_old' });
    await flush();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.streamCardId).toBe('om_new_card');

    ds.streamCardTurnGeneration = 1;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_successor';
    ds.streamCardId = undefined;
    await expect(postTurnStartingCard(ds, sessionReplyMock, 'om_turn_successor')).resolves.toBe(true);

    expect(sessionReplyMock).toHaveBeenCalledTimes(2);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
    await vi.waitFor(() => expect(pinMessageMock).toHaveBeenCalled());
    resolvePin(sameAppPin('om_new_card'));
    await __testOnly_waitForPinStreamingCardIdle();
  });

  it('persists the exact shared Herdr target reported by the worker', () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ worker: fakeWorker });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'persistent_backend_target',
      target: {
        backendType: 'herdr',
        sessionName: 'work',
        agentName: 'botmux-sid-read',
      },
    });

    expect(ds.session.persistentBackendTarget).toEqual({
      backendType: 'herdr',
      sessionName: 'work',
      agentName: 'botmux-sid-read',
    });
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('patches a static Codex card when executor tier changes without a screen update', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      workerPort: 9999,
      streamCardId: 'om_static_card',
      streamCardPending: false,
    });
    ds.session.cliId = 'codex';

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'codex_service_tier',
      snapshot: {
        model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
      },
    });
    await flush();
    expect(ds.codexServiceTier?.nonDefault).toBe(true);
    expect(JSON.parse(updateMessageMock.mock.calls.at(-1)![2])).toMatchObject({ serviceTierBadge: '⚡ priority' });

    fakeWorker.emit('message', {
      type: 'codex_service_tier',
      snapshot: {
        model: 'gpt-5.6-sol', serviceTier: 'default', nonDefault: false,
      },
    });
    await flush();
    expect(ds.codexServiceTier?.nonDefault).toBe(false);
    expect(JSON.parse(updateMessageMock.mock.calls.at(-1)![2]).serviceTierBadge).toBeUndefined();
  });

  it('clears tier state at worker-generation setup and ignores stale-worker updates', async () => {
    const staleWorker = makeFakeWorker();
    const replacement = makeFakeWorker();
    const ds = makeDs({
      worker: staleWorker,
      workerPort: 9999,
      streamCardId: 'om_static_card',
      codexServiceTier: {
        model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
      },
    });
    ds.session.cliId = 'claude-code';

    setupActiveWorkerHandlers(ds, staleWorker);
    expect(ds.codexServiceTier).toBeUndefined();
    ds.worker = replacement;
    staleWorker.emit('message', {
      type: 'codex_service_tier',
      snapshot: {
        model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
      },
    });
    await flush();

    expect(ds.codexServiceTier).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('does not rewrite a frozen card when teardown clears the live tier', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      workerPort: 9999,
      streamCardId: 'om_frozen_card',
      streamCardNonce: 'nonce_frozen',
      parkedStreamCardNonce: 'nonce_frozen',
    });
    ds.session.cliId = 'codex';

    setupActiveWorkerHandlers(ds, fakeWorker);
    updateMessageMock.mockClear();
    fakeWorker.emit('message', { type: 'codex_service_tier', snapshot: null });
    await flush();

    expect(ds.codexServiceTier).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('does not retain a pending tier refresh when no live card exists', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ worker: fakeWorker, workerPort: null, streamCardId: undefined });
    ds.session.cliId = 'codex';

    setupActiveWorkerHandlers(ds, fakeWorker);
    ds.pendingCodexTierCardRefresh = true;
    fakeWorker.emit('message', {
      type: 'codex_service_tier',
      snapshot: {
        model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
      },
    });
    await flush();

    expect(ds.pendingCodexTierCardRefresh).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('POST path forwards ready.turnId to sessionReply for initial alias cards', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ streamCardPending: true, streamCardId: undefined, worker: fakeWorker });
    const viewToken = 'view_cap'.padEnd(43, '0');

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'ready',
      port: 9999,
      token: 'tok_abc',
      viewToken,
      turnId: 'om_turn_ready',
    });
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(sessionReplyMock.mock.calls[0][4]).toBe('om_turn_ready');
    expect(ds.workerViewToken).toBe(viewToken);
    expect(JSON.stringify(sessionReplyMock.mock.calls[0][1])).toContain(`viewToken=${viewToken}`);
    const logs = loggerInfoMock.mock.calls.flat().join('\n');
    expect(logs).toContain('viewToken=[redacted]');
    expect(logs).not.toContain('view_cap');
  });

  it('skips the stale starting card when the explicit reply landed before worker ready', async () => {
    // A fast startup turn can finish through `botmux send` before ready; a
    // "Starting" card posted now would sit after the final reply forever.
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ streamCardPending: true, streamCardId: undefined, worker: fakeWorker });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'ready',
      port: 9999,
      token: 'tok_abc',
      turnId: 'om_turn_ready',
      replyAlreadySent: true,
    });
    await flush();

    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardId).toBeUndefined();
    // The terminal/runtime side of ready still applies.
    expect(ds.workerPort).toBe(9999);
  });

  it('ready POST keeps the dispatch-time topic when currentReplyTarget changes while awaiting Lark', async () => {
    let resolvePost!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolvePost = resolve;
    }));
    const now = new Date().toISOString();
    const targetA = { rootMessageId: 'om_topic_a', turnId: 'om_turn_a', updatedAt: now };
    const targetB = { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: now };
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      scope: 'chat',
      currentReplyTarget: targetA,
      session: {
        ...makeDs().session,
        scope: 'chat',
        currentReplyTarget: targetA,
        replyTargets: { om_turn_a: targetA, om_turn_b: targetB },
      },
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    expect(sessionReplyMock.mock.calls[0][4]).toBe('om_turn_a');
    ds.currentReplyTarget = targetB;
    ds.session.currentReplyTarget = targetB;
    resolvePost('om_new_card');
    await flush();

    expect(ds.streamCardReplyTargetKey).toBe('thread:om_topic_a');
  });

  it('screen_update POST keeps the dispatch-time topic when currentReplyTarget changes while awaiting Lark', async () => {
    let resolvePost!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolvePost = resolve;
    }));
    const now = new Date().toISOString();
    const targetA = { rootMessageId: 'om_topic_a', turnId: 'om_turn_a', updatedAt: now };
    const targetB = { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: now };
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      scope: 'chat',
      currentReplyTarget: targetA,
      session: {
        ...makeDs().session,
        scope: 'chat',
        currentReplyTarget: targetA,
        replyTargets: { om_turn_a: targetA, om_turn_b: targetB },
      },
      streamCardPending: true,
      streamCardId: undefined,
      workerReady: true,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'screen_update',
      content: 'working in topic A',
      status: 'working',
    });
    await flush();

    expect(sessionReplyMock.mock.calls[0][4]).toBe('om_turn_a');
    ds.currentReplyTarget = targetB;
    ds.session.currentReplyTarget = targetB;
    resolvePost('om_new_card');
    await flush();

    expect(ds.streamCardReplyTargetKey).toBe('thread:om_topic_a');
  });

  it('screen_update first card uses the runtime lane slot while posting to the visible root', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      runtimeRoutingAnchor: 'lane:source:screen-b',
      streamCardPending: true,
      streamCardId: undefined,
      workerReady: true,
      worker: fakeWorker,
    });
    const registry = new Map([[activeSessionKey(ds), ds]]);
    expect(registry.has(sessionKey('om_root', 'app_test'))).toBe(false);
    setActiveSessionsRegistry(registry);

    __testOnly_setupWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'screen_update',
      content: 'working in lane B',
      status: 'working',
    });
    await flush();

    expect(sessionReplyMock.mock.calls[0]?.[0]).toBe('om_root');
    expect(sessionReplyMock.mock.calls[0]?.[3]).toBe('app_test');
    expect(ds.streamCardId).toBe('om_new_card');
    expect(deleteMessageMock).not.toHaveBeenCalledWith('app_test', 'om_new_card');
  });

  it('screen_update POST discards stale results once remote retirement starts waiting', async () => {
    let resolvePost!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolvePost = resolve;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardId: undefined,
      workerReady: true,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'screen_update', content: 'working', status: 'working' });
    await flush();
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);

    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-screen-update' } as any;
    resolvePost('om_retired_screen_card');
    await flush();
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(deleteMessageMock).toHaveBeenCalledWith('app_test', 'om_retired_screen_card');
    expect(pinMessageMock).not.toHaveBeenCalledWith('app_test', 'om_retired_screen_card');
  });

  it('leaves a successor card intact when a stale screen-update POST rejects', async () => {
    let rejectPost!: (error: Error) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => {
      rejectPost = reject;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardId: undefined,
      workerReady: true,
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'screen_update', content: 'first', status: 'working' });
    await flush();
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);

    ds.streamCardId = 'om_successor';
    rejectPost(new Error('stale post rejected'));
    await flush();
    await flush();

    expect(ds.streamCardId).toBe('om_successor');
  });

  it('schedules the successor after a screen-update Pin loses ownership', async () => {
    let resolvePin!: (value: ReturnType<typeof sameAppPin>) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ worker: fakeWorker, workerReady: true, streamCardPending: true, streamCardPendingTurnId: 'om_turn_old', streamCardId: undefined });
    activate(ds);
    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'screen_update', content: 'old', status: 'working', turnId: 'om_turn_old' });
    await flush();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.streamCardId).toBe('om_new_card');

    ds.streamCardTurnGeneration = 1;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_successor';
    ds.streamCardId = undefined;
    await expect(postTurnStartingCard(ds, sessionReplyMock, 'om_turn_successor')).resolves.toBe(true);

    expect(sessionReplyMock).toHaveBeenCalledTimes(2);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
    await vi.waitFor(() => expect(pinMessageMock).toHaveBeenCalled());
    resolvePin(sameAppPin('om_new_card'));
    await __testOnly_waitForPinStreamingCardIdle();
  });

  it('treats port=0 as ready without Web Terminal and keeps screen/screenshot state flowing', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      session: { ...makeDs().session, backendType: 'zmx' },
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
      displayMode: 'screenshot',
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 0, token: 'unused', viewToken: 'unused-view' });
    await flush();

    expect(ds.workerReady).toBe(true);
    expect(ds.workerPort).toBeNull();
    expect(ds.workerToken).toBeNull();
    expect(ds.workerViewToken).toBeNull();
    expect(ds.session.webPort).toBeUndefined();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionReplyMock.mock.calls[0][1]).readUrl).toBe('');

    fakeWorker.emit('message', {
      type: 'screen_update',
      content: 'plain zmx history',
      status: 'idle',
    });
    fakeWorker.emit('message', {
      type: 'screenshot_uploaded',
      imageKey: 'img_zmx_history',
      status: 'idle',
    });
    await flush();

    expect(ds.lastScreenContent).toBe('plain zmx history');
    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.currentImageKey).toBe('img_zmx_history');
  });

  it('ignores every message from a replaced worker generation', async () => {
    const staleWorker = makeFakeWorker();
    const currentWorker = makeFakeWorker();
    const ds = makeDs({
      worker: currentWorker,
      workerReady: false,
      workerPort: null,
      lastScreenContent: 'current generation',
      lastScreenStatus: 'working',
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, staleWorker);
    staleWorker.emit('message', { type: 'ready', port: 9999, token: 'stale-token' });
    staleWorker.emit('message', {
      type: 'screen_update',
      content: 'stale generation',
      status: 'idle',
    });
    await flush();

    expect(ds.workerReady).toBe(false);
    expect(ds.workerPort).toBeNull();
    expect(ds.workerToken).toBeNull();
    expect(ds.lastScreenContent).toBe('current generation');
    expect(ds.lastScreenStatus).toBe('working');
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('doc-native session never posts a streaming card to the virtual doc: chat id', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      scope: 'chat',
      chatId: 'doc:doc_token_123',
      session: {
        ...makeDs().session,
        chatId: 'doc:doc_token_123',
        rootMessageId: 'doc:doc_token_123',
      },
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_doc' });
    await flush();

    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('POST path sends set_display_mode when displayMode is screenshot', async () => {
    const fakeWorker = makeFakeWorker();
    // streamCardPending = true forces POST path (no existing card to PATCH)
    const ds = makeDs({
      displayMode: 'screenshot',
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    // sessionReply should have been called (POST new card)
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    // worker.send should be called with set_display_mode
    expect(fakeWorker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }),
    );
  });

  it('ready first card uses the runtime lane slot while posting to the visible root', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      runtimeRoutingAnchor: 'lane:source:ready-b',
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    const registry = new Map([[activeSessionKey(ds), ds]]);
    expect(registry.has(sessionKey('om_root', 'app_test'))).toBe(false);
    setActiveSessionsRegistry(registry);

    __testOnly_setupWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_lane' });
    await flush();

    expect(sessionReplyMock.mock.calls[0]?.[0]).toBe('om_root');
    expect(sessionReplyMock.mock.calls[0]?.[3]).toBe('app_test');
    expect(ds.streamCardId).toBe('om_new_card');
    expect(deleteMessageMock).not.toHaveBeenCalledWith('app_test', 'om_new_card');
  });

  it('ready POST discards stale results once remote retirement starts waiting', async () => {
    let resolvePost!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolvePost = resolve;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc', turnId: 'om_turn_ready' });
    await flush();
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);

    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-ready' } as any;
    resolvePost('om_retired_ready_card');
    await flush();
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(deleteMessageMock).toHaveBeenCalledWith('app_test', 'om_retired_ready_card');
    expect(pinMessageMock).not.toHaveBeenCalledWith('app_test', 'om_retired_ready_card');
  });

  it('POST path does NOT send set_display_mode when displayMode is hidden', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      displayMode: 'hidden',
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    // worker.send should NOT be called with set_display_mode
    const sendCalls = fakeWorker.send.mock.calls;
    const displayModeCalls = sendCalls.filter(
      (args: any[]) => args[0]?.type === 'set_display_mode',
    );
    expect(displayModeCalls).toHaveLength(0);
  });

  it('preserves worker and pending Codex FIFO when the root is withdrawn during ready POST', async () => {
    sessionReplyMock.mockRejectedValueOnce(new MessageWithdrawnError('om_root'));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'dispatch-pending',
      turnId: 'turn-pending',
      state: 'prepared',
      content: 'pending',
    }];

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'ready', port: 9999, token: 'tok_abc', turnId: 'turn-pending',
    });
    await flush();

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(fakeWorker.kill).not.toHaveBeenCalled();
    expect(ds.session.codexAppDispatchLedger).toHaveLength(1);
  });

  it('PATCH path sends set_display_mode when displayMode is screenshot', async () => {
    const fakeWorker = makeFakeWorker();
    // Existing card + streamCardPending=false → PATCH path
    const ds = makeDs({
      displayMode: 'screenshot',
      streamCardPending: false,
      streamCardId: 'om_existing_card',
      worker: fakeWorker,
    });

    updateMessageMock.mockResolvedValueOnce(undefined);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    // updateMessage should have been called (PATCH existing card)
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ status: 'working' });
    // sessionReply should NOT be called (didn't fall through to POST)
    expect(sessionReplyMock).not.toHaveBeenCalled();
    // worker.send should be called with set_display_mode
    expect(fakeWorker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }),
    );
  });

  it('restored card PATCH uses the runtime lane slot while keeping the visible card id', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      runtimeRoutingAnchor: 'lane:source:restored-b',
      streamCardPending: false,
      streamCardId: 'om_lane_restored',
      worker: fakeWorker,
    });
    const registry = new Map([[activeSessionKey(ds), ds]]);
    expect(registry.has(sessionKey('om_root', 'app_test'))).toBe(false);
    setActiveSessionsRegistry(registry);

    __testOnly_setupWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_restored_lane' });
    await flush();

    expect(updateMessageMock).toHaveBeenCalledWith(
      'app_test',
      'om_lane_restored',
      expect.any(String),
      { beforeWrite: expect.any(Function) },
    );
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(ds.streamCardId).toBe('om_lane_restored');
  });

  it('silent recovery restores screenshot mode without touching the streaming card', async () => {
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', pinStreamingCard: true },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      displayMode: 'screenshot',
      suppressRecoveryCard: true,
      streamCardPending: false,
      streamCardId: 'om_existing_card',
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await primaryEffectsBarrier();

    expect(updateMessageMock).not.toHaveBeenCalled();
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(pinMessageMock).not.toHaveBeenCalled();
    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'set_display_mode',
      mode: 'screenshot',
    });

  });

  it('sentinel early-break (in-flight card POST) still sends set_display_mode', async () => {
    // The mojo-shape race: a headless backend reaches prompt-ready synchronously
    // on spawn, so a screen_update wins the card POST and `ready` finds
    // CARD_POSTING_SENTINEL already set. The old implementation broke out of the
    // handler right there and the fresh worker stayed displayMode='hidden'
    // forever ("waiting for first screenshot…"). Note: we only assert the
    // worker got the mode — the first screenshot_uploaded may still be dropped
    // by the streamCardPending gate; the next 10s cycle delivers it.
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      displayMode: 'screenshot',
      streamCardPending: false,
      streamCardId: CARD_POSTING_SENTINEL,
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    // No duplicate card POST while the sentinel is held.
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(fakeWorker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }),
    );
  });

  it('keeps silent listener startup, notifications and failure local while running the worker', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, displayMode: 'screenshot', streamingCardForced: true });
    ds.session.rootMessageId = 'ml:om_source';
    ds.session.messageListenerRun = { sourceMessageId: 'om_source', replyMode: 'none' };
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok' });
    await flush();
    expect(ds.workerReady).toBe(true);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }));
    worker.emit('message', { type: 'user_notify', message: 'requires attention' });
    worker.emit('message', { type: 'steer_accepted', turnId: 'om_turn', appTurnId: 'app_turn' });
    worker.emit('message', { type: 'error', message: 'invalid launch configuration' });
    await flush();
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(updateMessageMock).not.toHaveBeenCalled();
    expect(pinMessageMock).not.toHaveBeenCalled();
  });

  it('managed/silent-suppressed ready (apiOnly transport) still sends set_display_mode', async () => {
    // apiOnly makes auxUiSuppressedFor() return true — the "worker exists, no
    // card will ever be posted" shape. The mode re-sync must not be tied to
    // card delivery. Implementation is restored in finally: clearAllMocks()
    // does not undo a leaked mockImplementation for later tests.
    const originalGetBot = getBotMock.getMockImplementation();
    getBotMock.mockImplementation((() => ({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', apiOnly: true },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    })) as any);
    try {
      const fakeWorker = makeFakeWorker();
      const ds = makeDs({
        displayMode: 'screenshot',
        streamCardPending: false,
        streamCardId: undefined,
        worker: fakeWorker,
      });

      setupActiveWorkerHandlers(ds, fakeWorker);
      fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
      await flush();

      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(fakeWorker.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }),
      );
    } finally {
      getBotMock.mockImplementation(originalGetBot as any);
    }
  });

  it('streamingCardDisabled ready still sends set_display_mode', async () => {
    const originalGetBot = getBotMock.getMockImplementation();
    getBotMock.mockImplementation((() => ({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', disableStreamingCard: true },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    })) as any);
    try {
      const fakeWorker = makeFakeWorker();
      const ds = makeDs({
        displayMode: 'screenshot',
        streamCardPending: false,
        streamCardId: undefined,
        worker: fakeWorker,
      });

      setupActiveWorkerHandlers(ds, fakeWorker);
      fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
      await flush();

      expect(sessionReplyMock).not.toHaveBeenCalled();
      expect(fakeWorker.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'set_display_mode', mode: 'screenshot' }),
      );
    } finally {
      getBotMock.mockImplementation(originalGetBot as any);
    }
  });

  it('suppressed managed turn screenshot never lands in currentImageKey', async () => {
    // With the early re-sync, a worker can be uploading during a managed/silent
    // turn — that frame must not become the next visible card's image.
    const originalGetBot = getBotMock.getMockImplementation();
    getBotMock.mockImplementation((() => ({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', apiOnly: true },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    })) as any);
    try {
      const fakeWorker = makeFakeWorker();
      const ds = makeDs({
        displayMode: 'screenshot',
        streamCardPending: false,
        streamCardId: 'om_visible_card',
        worker: fakeWorker,
      });

      setupActiveWorkerHandlers(ds, fakeWorker);
      fakeWorker.emit('message', {
        type: 'screenshot_uploaded',
        imageKey: 'img_managed_frame',
        status: 'working',
        turnId: 'turn-managed',
      });
      await flush();

      expect(ds.currentImageKey).toBeUndefined();
      expect(updateMessageMock).not.toHaveBeenCalled();
    } finally {
      getBotMock.mockImplementation(originalGetBot as any);
    }
  });

  it('re-applies readiness when cli_session_id races a restored-card PATCH', async () => {
    let resolveRestorePatch!: () => void;
    updateMessageMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveRestorePatch = resolve;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      streamCardPending: false,
      streamCardId: 'om_existing_card',
      workingDir: '/tmp',
    });
    ds.session.cliId = 'traex';
    ds.session.cliSessionId = undefined;
    ds.session.workingDir = '/tmp';

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ localCliReady: false });

    fakeWorker.emit('message', { type: 'cli_session_id', cliSessionId: 'trae-native-ready' });
    await flush();
    expect(updateMessageMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(updateMessageMock.mock.calls[1][2])).toMatchObject({ localCliReady: true });

    resolveRestorePatch();
    await flush();
    await flush();

    expect(updateMessageMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(updateMessageMock.mock.calls.at(-1)![2])).toMatchObject({ localCliReady: true });
  });

  it('does not require cli_session_id for mode-aware managed tmux local attach readiness', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      streamCardPending: false,
      streamCardId: 'om_existing_card',
      workingDir: '/tmp',
    });
    ds.session.cliId = 'opencode';
    ds.session.backendType = 'tmux';
    ds.session.cliSessionId = undefined;
    ds.session.workingDir = '/tmp';

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ localCliReady: true });
  });

  // Regression: a re-fork that happens while streamCardPending is true (new turn
  // + worker had exited, e.g. resume) used to POST the "starting" card via the
  // ready path but leave streamCardPending=true. The next screen_update then took
  // the new-card POST branch and emitted a SECOND card ("working"), orphaning the
  // "starting" card (never frozen → recallFrozenCards can't withdraw it). The
  // ready POST path must clear streamCardPending so subsequent screen_updates
  // PATCH this card in place instead.
  it('POST path clears streamCardPending so the next screen_update PATCHes (no duplicate card)', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      displayMode: 'hidden',
      streamCardPending: true,
      streamCardId: undefined,
      worker: fakeWorker,
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    // POSTed exactly one card and committed its id.
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.streamCardId).toBe('om_new_card');
    // Flag cleared → a later screen_update will PATCH, not POST a 2nd card.
    expect(ds.streamCardPending).toBe(false);
  });

  it('ready POST starts a pending turn busy and reconciles a working update received in flight', async () => {
    let resolvePost!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolvePost = resolve;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      lastScreenStatus: 'idle',
      streamCardPending: true,
      streamCardPendingTurnId: 'om_turn_1',
      streamCardId: undefined,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'ready', port: 9999, token: 'tok_abc', turnId: 'om_turn_1',
    });
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionReplyMock.mock.calls[0][1])).toMatchObject({ status: 'starting' });

    fakeWorker.emit('message', {
      type: 'capture_identity', revision: 1, turnId: 'om_turn_1',
    });
    fakeWorker.emit('message', {
      type: 'screen_update',
      content: 'working after cold resume',
      status: 'working',
      turnId: 'om_turn_1',
    });
    await flush();
    expect(updateMessageMock).not.toHaveBeenCalled();

    resolvePost('om_new_card');
    await flush();
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(ds.streamCardId).toBe('om_new_card');
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_new_card');
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ status: 'working' });
  });

  it('ready POST without a pending new turn preserves the last live status', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      lastScreenStatus: 'idle',
      streamCardPending: false,
      streamCardId: undefined,
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionReplyMock.mock.calls[0][1])).toMatchObject({ status: 'idle' });
  });

  it('does not let an older ready POST consume a newer turn pending state', async () => {
    let resolveFirst!: (messageId: string) => void;
    let resolveSecond!: (messageId: string) => void;
    sessionReplyMock
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveSecond = resolve; }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: true,
      streamCardId: undefined,
      streamCardTurnGeneration: 1,
      streamCardPendingTurnId: 'om_turn_1',
      worker: fakeWorker,
    });
    activate(ds);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', {
      type: 'ready', port: 9999, token: 'tok_abc', turnId: 'om_turn_1',
    });
    await flush();
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);

    fakeWorker.emit('message', {
      type: 'screen_update',
      content: 'older turn working while its card posts',
      status: 'working',
      turnId: 'om_turn_1',
    });
    await flush();

    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 2;
    ds.streamCardPendingTurnId = 'om_turn_2';
    ds.currentTurnTitle = 'newer turn';
    resolveFirst('om_older_card');
    await flush();
    await flush();

    expect(sessionReplyMock).toHaveBeenCalledTimes(2);
    expect(sessionReplyMock.mock.calls[1][4]).toBe('om_turn_2');
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);
    expect(ds.streamCardPending).toBe(true);
    expect(updateMessageMock).not.toHaveBeenCalled();

    resolveSecond('om_newer_card');
    await flush();
    await flush();

    expect(ds.streamCardId).toBe('om_newer_card');
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
  });

  it('patches the active card when cli_session_id makes local resume ready', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      workerPort: 9999,
      streamCardId: 'om_existing_card',
      workingDir: '/tmp',
    });
    activate(ds);
    ds.session.cliId = 'traex';
    ds.session.cliSessionId = undefined;
    ds.session.workingDir = '/tmp';
    ds.adoptedFrom = { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'traex', cwd: '/tmp' };
    ds.session.adoptedFrom = { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'traex', cwd: '/tmp' };

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'cli_session_id', cliSessionId: 'trae-native-ready' });
    await flush();

    expect(ds.session.cliSessionId).toBe('trae-native-ready');
    expect(ds.adoptedFrom.sessionId).toBe('trae-native-ready');
    expect(ds.session.adoptedFrom.sessionId).toBe('trae-native-ready');
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_existing_card');
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ localCliReady: true });
  });

  it('defers the readiness patch until an in-flight card POST has a message id', async () => {
    let resolveReply!: (messageId: string) => void;
    sessionReplyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
      resolveReply = resolve;
    }));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      streamCardPending: true,
      streamCardId: undefined,
      workingDir: '/tmp',
    });
    activate(ds);
    ds.session.cliId = 'traex';
    ds.session.cliSessionId = undefined;
    ds.session.workingDir = '/tmp';

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);

    fakeWorker.emit('message', { type: 'cli_session_id', cliSessionId: 'trae-native-ready' });
    await flush();
    expect(ds.pendingLocalCliButtonRefresh).toBe(true);
    expect(updateMessageMock).not.toHaveBeenCalled();

    resolveReply('om_new_card');
    await flush();
    await flush();

    expect(ds.streamCardId).toBe('om_new_card');
    expect(ds.pendingLocalCliButtonRefresh).toBeUndefined();
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_new_card');
    expect(JSON.parse(updateMessageMock.mock.calls[0][2])).toMatchObject({ localCliReady: true });
  });

  it('keeps a delivered fallback card/session alive when its readiness patch fails', async () => {
    let resolveFallbackReply!: (messageId: string) => void;
    sessionReplyMock
      .mockRejectedValueOnce(new Error('streaming POST failed'))
      .mockImplementationOnce(() => new Promise<string>((resolve) => {
        resolveFallbackReply = resolve;
      }));
    updateMessageMock.mockRejectedValueOnce(new Error('fallback PATCH failed'));
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({ worker: fakeWorker, workingDir: '/tmp' });
    activate(ds);
    ds.session.cliId = 'traex';
    ds.session.cliSessionId = undefined;
    ds.session.workingDir = '/tmp';

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(sessionReplyMock).toHaveBeenCalledTimes(2);

    fakeWorker.emit('message', { type: 'cli_session_id', cliSessionId: 'trae-native-ready' });
    await flush();
    resolveFallbackReply('om_fallback_card');
    await flush();
    await flush();

    expect(updateMessageMock).toHaveBeenCalledWith(
      'app_test',
      'om_fallback_card',
      expect.any(String),
      { beforeWrite: expect.any(Function) },
    );
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('does not leak an unhandled rejection when both the streaming and static fallback POSTs fail', async () => {
    // Regression: the static-fallback catch rethrew a plain Lark API error out of
    // the fire-and-forget worker message handler, so every cold wake of a session
    // with a bad reply target surfaced as a daemon-level unhandled rejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      sessionReplyMock
        .mockRejectedValueOnce(new Error('streaming POST failed'))
        .mockRejectedValueOnce(new Error('fallback POST failed'));
      const fakeWorker = makeFakeWorker();
      const ds = makeDs({ worker: fakeWorker, workingDir: '/tmp' });
      activate(ds);

      setupActiveWorkerHandlers(ds, fakeWorker);
      fakeWorker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
      await flush();
      await flush();
      await new Promise((resolve) => setImmediate(resolve));

      expect(sessionReplyMock).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
      expect(ds.streamCardId).toBeUndefined();
      expect(closeSessionMock).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('prompt_ready sends a pending raw slash command once', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal ship the onboarding flow',
      pendingRawInputEnqueuedAt: 1_700_000_001_000,
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      queueHandoffId: expect.any(String),
      content: '/goal ship the onboarding flow',
      enqueuedAt: 1_700_000_001_000,
    });
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawInputEnqueuedAt).toBeUndefined();

    fakeWorker.send.mockClear();
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(fakeWorker.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'raw_input' }),
    );
  });

  it('retains same-generation durable raw IPC evidence after the one-shot buffer dequeues', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal durable raw replay fence',
      pendingRawTurnId: 'om_durable_raw_turn',
      pendingRawDurablePrimary: true,
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawDurablePrimary).toBeUndefined();
    expect(hasCurrentDurableRawInputDispatch(ds, 'om_durable_raw_turn')).toBe(true);
    expect(ds.session.durablePrimaryInputCommits).toBeUndefined();

    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
    expect(hasCurrentDurableRawInputDispatch(ds, 'om_durable_raw_turn')).toBe(false);
  });

  it('does not record durable raw dispatch evidence when the worker rejects IPC', async () => {
    const fakeWorker = makeFakeWorker();
    fakeWorker.connected = false;
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal rejected durable raw',
      pendingRawTurnId: 'om_durable_raw_rejected',
      pendingRawDurablePrimary: true,
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(hasCurrentDurableRawInputDispatch(ds, 'om_durable_raw_rejected')).toBe(false);
    expect(ds.durableRawInputDispatches).toBeUndefined();
    expect(ds.session.durablePrimaryInputCommits).toBeUndefined();
  });

  it('clears durable raw preparation without accepted evidence when identity preparation fails', async () => {
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: closeSessionMock,
      prepareRawInputTurn: () => { throw new Error('identity preparation failed'); },
    });
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal prepare failure remains retryable',
      pendingRawTurnId: 'om_durable_raw_prepare_failure',
      pendingRawDurablePrimary: true,
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(ds.durableRawInputPreparation).toBeUndefined();
    expect(hasCurrentDurableRawInputDispatch(ds, 'om_durable_raw_prepare_failure')).toBe(false);
    expect(fakeWorker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
  });

  it('makes an old durable raw preparation inert immediately when the worker generation changes', async () => {
    let releasePrepare!: () => void;
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: closeSessionMock,
      prepareRawInputTurn: () => new Promise<void>(resolve => { releasePrepare = resolve; }),
    });
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal replaced during preparation',
      pendingRawTurnId: 'om_durable_raw_replaced',
      pendingRawDurablePrimary: true,
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();
    expect(hasCurrentDurableRawInputPreparation(ds, 'om_durable_raw_replaced')).toBe(true);

    ds.worker = makeFakeWorker();
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
    ds.session.workerGeneration = ds.workerGeneration;
    expect(hasCurrentDurableRawInputPreparation(ds, 'om_durable_raw_replaced')).toBe(false);
    releasePrepare();
    await flush();

    expect(ds.durableRawInputPreparation).toBeUndefined();
    expect(hasCurrentDurableRawInputDispatch(ds, 'om_durable_raw_replaced')).toBe(false);
    expect(fakeWorker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
  });

  it('replays a restored raw opening with its durable token and releases only on the matching ACK', async () => {
    const submitted = vi.fn(async () => true);
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: closeSessionMock,
      onQueuedActivationSubmitted: submitted,
    });
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal RESTORED_RAW_N',
      initialStartPending: true,
    } as Partial<DaemonSession>);
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'raw-activation-token',
      queuedActivationTurnId: 'turn-raw-n',
      pendingRepoSetup: {
        mode: 'picker', prompt: '', rawInput: '/goal RESTORED_RAW_N', turnId: 'turn-raw-n',
      },
    });

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      queueHandoffId: expect.any(String),
      content: '/goal RESTORED_RAW_N',
      queuedActivationToken: 'raw-activation-token',
      turnId: 'turn-raw-n',
    });
    expect(submitted).not.toHaveBeenCalled();

    fakeWorker.emit('message', {
      type: 'queued_activation_submitted',
      sessionId: ds.session.sessionId,
      activationToken: 'raw-activation-token',
    });
    await flush();
    expect(submitted).toHaveBeenCalledWith(ds, 'raw-activation-token');
  });

  it('prompt_ready bundles the buffered follow-up ONTO the raw_input IPC (single atomic message)', async () => {
    // Two separate IPCs would race inside the worker: its async message
    // handlers don't serialize, and raw_input awaits 200ms between sendText
    // and Enter — a separate `message` IPC could write into that window. The
    // follow-up must therefore ride on the raw_input message itself.
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal ship the onboarding flow',
      pendingRawInputEnqueuedAt: 1_700_000_001_000,
      pendingRawTurnId: 'om_goal_turn',
      pendingFollowUpInput: {
        userPrompt: '另外帮我顺手看下 CI',
        cliInput: '<user_message>另外帮我顺手看下 CI</user_message>',
        displayText: '另外帮我顺手看下 CI',
        enqueuedAt: 1_700_000_002_000,
        turnId: 'om_followup_turn',
      },
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    // Exactly ONE outbound IPC carrying both payloads — never a separate
    // `message` IPC that could race the raw_input handler.
    expect(fakeWorker.send).toHaveBeenCalledTimes(1);
    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      queueHandoffId: expect.any(String),
      content: '/goal ship the onboarding flow',
      enqueuedAt: 1_700_000_001_000,
      turnId: 'om_goal_turn',
      followUpContent: '<user_message>另外帮我顺手看下 CI</user_message>',
      followUpDisplayText: '另外帮我顺手看下 CI',
      followUpEnqueuedAt: 1_700_000_002_000,
      followUpTurnId: 'om_followup_turn',
    });
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawTurnId).toBeUndefined();
    expect(ds.pendingFollowUpInput).toBeUndefined();

    fakeWorker.send.mockClear();
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();
    expect(fakeWorker.send).not.toHaveBeenCalled();
  });

  it('prompt_ready preserves a clean sidecar whose gate was frozen on when staged', async () => {
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal ship',
      pendingFollowUpInput: {
        userPrompt: 'clean',
        cliInput: '<user_message>legacy</user_message>',
        codexAppInput: { text: 'clean' },
        codexAppInputGateFrozen: true,
      },
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      queueHandoffId: expect.any(String),
      content: '/goal ship',
      followUpContent: '<user_message>legacy</user_message>',
      followUpCodexAppInput: { text: 'clean' },
    });
  });

  it('prompt_ready keeps a staged-off follow-up legacy even if config is now on', async () => {
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex-app', codexAppCleanInput: true },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    const fakeWorker = makeFakeWorker();
    const ds = makeDs({
      worker: fakeWorker,
      pendingRawInput: '/goal ship',
      pendingFollowUpInput: {
        userPrompt: 'legacy',
        cliInput: '<user_message>legacy</user_message>',
        codexAppInputGateFrozen: true,
      },
    } as Partial<DaemonSession>);
    ds.session.cliId = 'codex-app' as any;

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();

    expect(fakeWorker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      queueHandoffId: expect.any(String),
      content: '/goal ship',
      followUpContent: '<user_message>legacy</user_message>',
    });
  });

  it('prompt_ready without pending raw input never emits the buffered follow-up alone', async () => {
    const fakeWorker = makeFakeWorker();
    // Follow-up input only exists alongside pendingRawInput (built at the same
    // fork site); if state drifts, it must not fire without the raw command.
    const ds = makeDs({
      worker: fakeWorker,
      pendingFollowUpInput: { userPrompt: 'x', cliInput: '<user_message>x</user_message>' },
    } as Partial<DaemonSession>);

    setupActiveWorkerHandlers(ds, fakeWorker);
    fakeWorker.emit('message', { type: 'prompt_ready' });
    await flush();
    expect(fakeWorker.send).not.toHaveBeenCalled();
  });
});


describe('screenshot_uploaded: turn-exact target and source isolation', () => {
  let sessionReplyMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    sessionReplyMock = vi.fn(async () => 'om_successor_card');
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    setActiveSessionsRegistry(new Map());
  });

  function screenshotDs(overrides?: Partial<DaemonSession>): { ds: DaemonSession; worker: any } {
    const worker = makeFakeWorker();
    const ds = makeDs({
      scope: 'chat',
      displayMode: 'screenshot',
      workerReady: true,
      streamCardPending: false,
      streamCardId: 'om_live_card',
      streamCardNonce: 'nonce_live',
      currentTurnId: 'om_turn_current',
      worker,
      ...overrides,
    } as Partial<DaemonSession>);
    setupActiveWorkerHandlers(ds, worker);
    return { ds, worker };
  }

  it('accepts a same-turn frame, records its provenance and PATCHes the current card', async () => {
    const { ds, worker } = screenshotDs();
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_current', status: 'working',
      turnId: 'om_turn_current', dispatchAttempt: 1,
    });
    await flush();
    expect(ds.currentImageKey).toBe('img_current');
    expect(ds.currentImageSource).toEqual({ imageKey: 'img_current', turnId: 'om_turn_current', dispatchAttempt: 1 });
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_live_card');
  });

  it('keeps accepting frames without a turnId (idle/local input compatibility)', async () => {
    const { ds, worker } = screenshotDs();
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_idle', status: 'idle' });
    await flush();
    expect(ds.currentImageKey).toBe('img_idle');
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
  });

  it('attempt high-water: a newer attempt observed via managed_turn_origin rejects an older attempt frame; the newer one lands', async () => {
    const { ds, worker } = screenshotDs({ currentTurnId: 'om_turn_current' });
    worker.emit('message', {
      type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'cap',
      turnId: 'om_turn_current', dispatchAttempt: 3,
    });
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_attempt_2', status: 'working', turnId: 'om_turn_current', dispatchAttempt: 2,
    });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_attempt_3', status: 'working', turnId: 'om_turn_current', dispatchAttempt: 3,
    });
    await flush();
    expect(ds.currentImageKey).toBe('img_attempt_3');
    // A later older-attempt frame cannot overwrite the cached newer one.
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_attempt_1', status: 'working', turnId: 'om_turn_current', dispatchAttempt: 1,
    });
    await flush();
    expect(ds.currentImageKey).toBe('img_attempt_3');
  });

  it('a silent scheduled turn frame never lands in the cache in an ordinary group', async () => {
    const { ds, worker } = screenshotDs({
      silentScheduledTurns: new Map([['om_turn_current', Date.now()]]),
    });
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_silent', status: 'working', turnId: 'om_turn_current',
    });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('a durable-suppressed (managed replay) attempt frame never lands in the cache', async () => {
    const { ds, worker } = screenshotDs({
      suppressedFinalOutputTurns: new Map([['om_turn_current', 2]]),
    } as Partial<DaemonSession>);
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_replay', status: 'working',
      turnId: 'om_turn_current', dispatchAttempt: 2,
    });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('a chat-scope substitute turn frame is not cached even when the card is force-enabled', async () => {
    const { ds, worker } = screenshotDs({
      streamingCardForced: true,
      currentReplyTarget: {
        rootMessageId: 'om_substitute_trigger',
        turnId: 'om_turn_current',
        updatedAt: new Date().toISOString(),
        substitute: true,
      },
    });
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_substitute', status: 'working', turnId: 'om_turn_current',
    });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('managedAuxUiSuppressedFor stays in parity with the inline handler gate', async () => {
    const cases: Array<[string, Partial<DaemonSession>, string | undefined, number | undefined, boolean]> = [
      ['plain user turn', {}, 'om_turn_current', undefined, false],
      ['no turn id', {}, undefined, undefined, false],
      ['silent scheduled', { silentScheduledTurns: new Map([['om_turn_current', Date.now()]]) }, 'om_turn_current', undefined, true],
      ['replay attempt at watermark', { suppressedFinalOutputTurns: new Map([['om_turn_current', 2]]) } as any, 'om_turn_current', 2, true],
      ['newer attempt above watermark', { suppressedFinalOutputTurns: new Map([['om_turn_current', 2]]) } as any, 'om_turn_current', 3, false],
    ];
    for (const [label, overrides, turnId, attempt, expected] of cases) {
      vi.clearAllMocks();
      const { ds, worker } = screenshotDs(overrides);
      expect(managedAuxUiSuppressedFor(ds, turnId, attempt), label).toBe(expected);
      worker.emit('message', {
        type: 'screenshot_uploaded', imageKey: `img_${label}`, status: 'working',
        ...(turnId ? { turnId } : {}), ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
      });
      await flush();
      // The inline closure gate decides whether the frame is cached.
      expect(ds.currentImageKey === undefined, label).toBe(expected);
    }
    // Meeting-driven (dispatchAttempt on a receiver session) and apiOnly.
    const { ds: meeting, worker: meetingWorker } = screenshotDs();
    (meeting.session as any).vcMeetingReceiver = true;
    expect(managedAuxUiSuppressedFor(meeting, 'om_turn_current', 1)).toBe(true);
    meetingWorker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_meeting', status: 'working', turnId: 'om_turn_current', dispatchAttempt: 1,
    });
    await flush();
    expect(meeting.currentImageKey).toBeUndefined();
  });

  it('records the publication proof when worker-ready POSTs a fresh card', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ streamCardPending: true, streamCardId: undefined, worker, streamCardTurnGeneration: 3 });
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(ds.streamCardId).toBe('om_successor_card');
    expect(ds.lastPublishedStreamingCardIdentity).toEqual({
      messageId: 'om_successor_card',
      nonce: ds.streamCardNonce,
      sessionId: 'sid-ready-test',
      larkAppId: 'app_test',
      anchorId: sessionAnchorId(ds),
      runtimeKey: activeSessionKey(ds),
      turnGeneration: 3,
    });
  });

  it('records the proof after a verified PATCH of the persisted card, and drops it when that PATCH fails', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: false, streamCardId: 'om_persisted', streamCardNonce: 'nonce_persisted', worker,
    });
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(ds.lastPublishedStreamingCardIdentity).toMatchObject({ messageId: 'om_persisted', nonce: 'nonce_persisted' });

    const worker2 = makeFakeWorker();
    const ds2 = makeDs({
      streamCardPending: false, streamCardId: 'om_persisted_gone', streamCardNonce: 'nonce_gone', worker: worker2,
      lastPublishedStreamingCardIdentity: {
        messageId: 'om_persisted_gone', nonce: 'nonce_gone', sessionId: 'sid-ready-test',
        larkAppId: 'app_test', anchorId: 'oc_chat', runtimeKey: 'x', turnGeneration: 0,
      },
    });
    updateMessageMock.mockImplementationOnce(async () => { throw new MessageWithdrawnError('om_persisted_gone'); });
    // The follow-up fresh POST also fails, so nothing re-records a proof.
    sessionReplyMock.mockRejectedValueOnce(new Error('post failed'));
    setupActiveWorkerHandlers(ds2, worker2);
    worker2.emit('message', { type: 'ready', port: 9999, token: 'tok_abc' });
    await flush();
    expect(ds2.streamCardId).toBeUndefined();
    // The withdrawn message is never provable as the current card again.
    expect(ds2.lastPublishedStreamingCardIdentity).toBeUndefined();
  });
});

describe('worker-authoritative handoff live card', () => {
  const handoff = { source: { type: 'ui' as const }, target: { kind: 'turn' as const },
    envelope: { format: 'handoff', sourceName: 'team', trusted: false as const },
    presentation: { liveCard: 'on-start' as const, title: '审查上传取消修复' } };

  async function prepare(disabled = false) {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', cliId: 'claude-code', disableStreamingCard: disabled }, resolvedAllowedUsers: [] });
    const reply = vi.fn<Parameters<typeof postTurnStartingCard>[1]>(async () => 'om_handoff_card');
    const onStart = vi.fn((ds: DaemonSession, title: string, turnId: string) => {
      ds.currentTurnId = turnId; ds.currentTurnTitle = title;
      ds.streamCardPending = true; ds.streamCardPendingTurnId = turnId;
      ds.streamCardTurnGeneration = (ds.streamCardTurnGeneration ?? 0) + 1;
      void postTurnStartingCard(ds, reply, turnId);
    });
    initWorkerPool({ sessionReply: reply, getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn(), onTriggerTurnStarted: onStart });
    const worker = makeFakeWorker();
    const ds = makeDs({ scope: 'chat', worker, workerPort: 9999, workerToken: 'tok',
      streamCardId: 'om_previous', streamCardNonce: 'old-nonce', streamCardReplyTargetKey: 'plain:oc_chat' });
    ds.session.scope = 'chat'; ds.session.rootMessageId = 'oc_chat';
    setupActiveWorkerHandlers(ds, worker);
    return { ds, worker, reply, onStart };
  }

  it.each([true, false])('keeps a queued handoff silent and posts once on commit (previous card=%s)', async previous => {
    const { ds, worker, reply, onStart } = await prepare();
    if (!previous) { ds.streamCardId = undefined; ds.streamCardNonce = undefined; }
    armTriggerStreamingCard(ds, handoff, 'trg_review');
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok', turnId: 'trg_review' });
    await flush(); expect(reply).not.toHaveBeenCalled();
    expect(updateMessageMock).not.toHaveBeenCalled();
    worker.emit('message', { type: 'screen_update', content: 'queued', status: 'working', turnId: 'trg_review' });
    await flush();
    expect(reply).not.toHaveBeenCalled();
    expect(updateMessageMock).not.toHaveBeenCalled();
    worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_review' });
    await flush(); await flush();
    expect(onStart).toHaveBeenCalledExactlyOnceWith(ds, '审查上传取消修复', 'trg_review');
    expect(reply).toHaveBeenCalledTimes(1); expect(ds.streamCardId).toBe('om_handoff_card');
    if (previous) expect(deleteMessageMock.mock.calls.map(call => call.slice(0, 2))).toContainEqual(['app_test', 'om_previous']);
    else expect(deleteMessageMock).not.toHaveBeenCalled();
    worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_review' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_unrelated_user' });
    await flush(); expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each(['working', 'limited'] as const)('keeps a pending trigger screenshot (%s) off the old hidden card', async status => {
    vi.useFakeTimers();
    try {
      const { ds, worker, reply, onStart } = await prepare();
      const turnId = 'trg_review';
      const captureRevision = 1;
      const quota = {
        limited: true, kind: 'usage', source: 'antigravity-error-composer', relativeResetKey: 'usage:3600000:queued',
        retryAtMs: Date.now() + 3_600_000, retryLabel: '1h', retryReady: false,
      } as const;
      const screenshot = { type: 'screenshot_uploaded', turnId, captureRevision } as const;
      armTriggerStreamingCard(ds, handoff, turnId);
      worker.emit('message', { type: 'capture_identity', turnId, revision: captureRevision });
      worker.emit('message', { ...screenshot, imageKey: 'img_queued', status, usageLimit: status === 'limited' ? quota : undefined });
      await vi.advanceTimersByTimeAsync(0);
      // The matching frame was accepted, but the trigger still owns no card.
      expect(ds.currentImageKey).toBe('img_queued');
      expect(ds.streamCardId).toBe('om_previous');
      expect(updateMessageMock).not.toHaveBeenCalled();
      expect(reply.mock.calls.filter(call => call[2] === 'interactive')).toHaveLength(0);

      worker.emit('message', { type: 'turn_input_committed', turnId });
      await vi.advanceTimersByTimeAsync(0);
      expect(onStart).toHaveBeenCalledOnce();
      expect(reply.mock.calls.filter(call => call[2] === 'interactive')).toHaveLength(1);
      expect(ds.streamCardId).toBe('om_handoff_card');
      const afterCommit = updateMessageMock.mock.calls.length;

      worker.emit('message', {
        ...screenshot, imageKey: 'img_committed', status: 'limited',
        usageLimit: { ...quota, relativeResetKey: 'usage:3600000:committed' },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.currentImageKey).toBe('img_committed');
      const framePatches = updateMessageMock.mock.calls.slice(afterCommit);
      expect(framePatches.map(call => call.slice(0, 2))).toEqual([['app_test', 'om_handoff_card']]);
      expect(JSON.parse(String(framePatches[0]?.[2])).status).toBe('limited');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a manually posted replacement live and safe from repeated completion', async () => {
    const { ds, worker, reply } = await prepare();
    ds.currentTurnId = 'trg_review';
    ds.session.handoffLiveCard = { turnId: 'trg_review', sequence: 0 };
    // A previously forced card must not authorize automatic revival.
    ds.streamingCardForced = true;
    const event = { kind: 'complete', turnId: 'trg_review', sequence: 1, resultMessageId: 'om_result' } as const;
    const effects = { persist: vi.fn(), patch: vi.fn(), remove: vi.fn(async () => {}), clear: vi.fn() };
    await applyHandoffCardEvent(ds, event, effects);
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok', turnId: 'trg_review' });
    worker.emit('message', { type: 'screen_update', content: 'late', status: 'working', turnId: 'trg_review' });
    await flush();
    expect(reply).not.toHaveBeenCalled();
    expect(updateMessageMock).not.toHaveBeenCalled();
    let resolvePost!: (id: string) => void;
    const manualReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const manualPost = postFreshStreamingCard(ds, manualReply);
    await applyHandoffCardEvent(ds, event, effects); // old retry while manual POST is pending
    resolvePost('om_manual');
    expect(await manualPost).toBe(true);
    await applyHandoffCardEvent(ds, event, effects);
    expect(effects.remove.mock.calls.every(([id]) => id === 'om_previous')).toBe(true);
    expect(ds.streamCardId).toBe('om_manual');
    worker.emit('message', { type: 'screen_update', content: 'manual update', status: 'idle', turnId: 'trg_review' });
    await vi.waitFor(() => expect(updateMessageMock).toHaveBeenCalledWith(
      'app_test', 'om_manual', expect.any(String), { beforeWrite: expect.any(Function) },
    ));
    expect(reply).not.toHaveBeenCalled();
  });

  it('honors a bot that explicitly disabled its card', async () => {
    const { ds, worker, reply, onStart } = await prepare(true);
    armTriggerStreamingCard(ds, handoff, 'trg_review');
    worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_review' });
    await flush(); expect(onStart).not.toHaveBeenCalled(); expect(reply).not.toHaveBeenCalled();
  });

  it('does not publish from a replaced worker generation', async () => {
    const { ds, worker, reply, onStart } = await prepare();
    armTriggerStreamingCard(ds, handoff, 'trg_review');
    ds.worker = makeFakeWorker();
    worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_review' });
    await flush(); expect(onStart).not.toHaveBeenCalled(); expect(reply).not.toHaveBeenCalled();
  });
});

// ─── Ported from Alex's independent acceptance review (round 1) ───────────
describe('independent acceptance screenshot gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_fresh'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
  });
  it('independent acceptance: untagged frame must not bypass a silent current turn', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_visible', currentTurnId: 'silent_turn', silentScheduledTurns: new Map([['silent_turn', Date.now()]]) });
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_private_untagged', status: 'working' });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });
  it('independent acceptance: old same-turn dispatch attempt must not replace current capture', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_visible', currentTurnId: 'same_turn', managedTurnOrigin: { capability: 'test', turnId: 'same_turn', dispatchAttempt: 2 } });
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_old_attempt', status: 'idle', turnId: 'same_turn', dispatchAttempt: 1 });
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });
  it('independent acceptance: disconnected worker must not promise a fresh frame', async () => {
    const { canExpectFreshStreamingScreenshot } = await import('../src/core/worker-pool.js');
    const ds = makeDs({ workerReady: true, streamCardId: 'om_visible' });
    (ds.worker as any).connected = false;
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(false);
  });
});


describe('independent acceptance currentTurnId compatibility', () => {
  it('independent acceptance: a legitimate committed HTTP turn must not be rejected by the earlier IM lineage id', async () => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_fresh'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, workerGeneration: 1, displayMode: 'screenshot', streamCardId: 'om_existing_card', currentTurnId: 'om_previous_im_turn', scope: 'chat' });
    ds.session.workerGeneration = 1;
    setupActiveWorkerHandlers(ds, worker);
    // trigger-session.ts prepareTriggerPresentation calls this for every HTTP
    // follow-up. Without presentation.liveCard='on-start' it leaves the older
    // IM currentTurnId intact; input-commit below is the actual worker receipt.
    armTriggerStreamingCard(ds, { target: { sessionId: ds.session.sessionId }, prompt: 'next', options: { asyncReturnSessionId: true } } as any, 'trg_http_current', false);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'trg_http_current' });
    await flush();
    expect(ds.currentTurnId).toBe('om_previous_im_turn');
    expect(ds.replyCardRunningTurnId).toBe('trg_http_current');
    updateMessageMock.mockClear();
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_http_current', status: 'working', turnId: 'trg_http_current' });
    await flush();
    expect(ds.currentImageKey).toBe('img_http_current');
    expect(updateMessageMock).toHaveBeenCalled();
  });
});

describe('turn_input_committed without a dispatch receipt', () => {
  const ingressBaseMs = Date.parse('2026-11-07T08:00:00.000Z');
  const ingressAt = (offsetSec: number) => new Date(ingressBaseMs + offsetSec * 1000).toISOString();

  function prepareChatSession() {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_unused'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, workerGeneration: 1, scope: 'chat' });
    ds.session.scope = 'chat'; ds.session.rootMessageId = 'oc_chat'; ds.session.workerGeneration = 1;
    setupActiveWorkerHandlers(ds, worker);
    return { ds, worker };
  }

  it('logs a rootless chat-scope Lark turn at debug instead of warn', async () => {
    const { ds, worker } = prepareChatSession();
    beginReplyTargetTurn(ds, undefined, 'om_flat_turn', ingressAt(0), { inThread: false });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_flat_turn' });
    await flush();
    expect(ds.session.dispatchInputReceipts).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('om_flat_turn'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('om_flat_turn'));
  });

  it.each([
    ['its topic binding was evicted before the commit', (ds: DaemonSession) => {
      beginReplyTargetTurn(ds, 'om_seed', 'om_kickoff', ingressAt(0), { inThread: true });
      for (let i = 1; i <= REPLY_TARGETS_MAX; i++) {
        beginReplyTargetTurn(ds, undefined, `om_later_${i}`, ingressAt(i), { inThread: false });
      }
    }],
    ['it was folded flat out of a topic', (ds: DaemonSession) => {
      beginReplyTargetTurn(ds, undefined, 'om_kickoff', ingressAt(0), { inThread: true, foldedRootId: 'om_answered' });
    }],
  ])('still warns for a Lark turn that arrived inside a topic when %s', async (_label, ingress) => {
    const { ds, worker } = prepareChatSession();
    ingress(ds);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await flush();
    expect(ds.session.dispatchInputReceipts?.om_kickoff).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('om_kickoff'));
  });
});


// ─── V3 capture identity + display target (daemon side) ──────────────────
//
// Sequences follow docs/superpowers/specs/2026-10-11-card-display-capture-identity-v3.md §5.
// Identity comes ONLY from capture_identity (worker write points). Input
// receipts are emitted as distractors and must never advance or roll it back.

describe('V3 capture identity and display target', () => {
  let sessionReplyMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    sessionReplyMock = vi.fn(async () => 'om_unused_card');
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    setActiveSessionsRegistry(new Map());
  });

  function liveDs(overrides?: Partial<DaemonSession>): { ds: DaemonSession; worker: any } {
    const worker = makeFakeWorker();
    const ds = makeDs({
      scope: 'chat',
      displayMode: 'screenshot',
      workerReady: true,
      streamCardPending: false,
      streamCardId: 'om_card_A',
      streamCardNonce: 'nonce_A',
      currentTurnId: 'om_turn_A',
      streamCardTurnGeneration: 1,
      worker,
      ...overrides,
    } as Partial<DaemonSession>);
    setupActiveWorkerHandlers(ds, worker);
    return { ds, worker };
  }
  const identity = (worker: any, revision: number, turnId?: string, dispatchAttempt?: number) =>
    worker.emit('message', {
      type: 'capture_identity', revision,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
  const frame = (worker: any, imageKey: string, captureRevision?: number, turnId?: string, dispatchAttempt?: number) =>
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey, status: 'working',
      ...(captureRevision !== undefined ? { captureRevision } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
  const patchedIds = () => updateMessageMock.mock.calls.map(c => c[1]);
  async function publishNewTurnCard(ds: DaemonSession, turnId: string, messageId: string): Promise<void> {
    ds.currentTurnId = turnId;
    ds.streamCardTurnGeneration = (ds.streamCardTurnGeneration ?? 0) + 1;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = turnId;
    ds.currentImageKey = undefined;
    sessionReplyMock.mockResolvedValueOnce(messageId);
    expect(await postTurnStartingCard(ds, sessionReplyMock as any, turnId)).toBe(true);
    await flush();
    expect(ds.streamCardId).toBe(messageId);
    expect(ds.streamCardPending).toBe(false);
  }

  it('seq 1: enqueue ACKs for B/C never move identity off A; a duplicate old ACK never rolls back active C', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_turn_B' }); // enqueue ACK
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_turn_C' }); // enqueue ACK
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 1, turnId: 'om_turn_A' });
    frame(worker, 'img_A_running', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_A_running');
    expect(patchedIds()).toEqual(['om_card_A']);

    identity(worker, 2, 'om_turn_C'); // C really written (B was cancelled)
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_turn_A' }); // historical re-ACK
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 2, turnId: 'om_turn_C' });
    frame(worker, 'img_C_current', 2, 'om_turn_C');
    await flush();
    expect(ds.currentImageKey).toBe('img_C_current');
    frame(worker, 'img_A_late', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_C_current');
  });

  it('seq 2: B card then C card published while A runs (rev-min counterexample): A and B frames never fill C; C unlocks only on its own match', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 10, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B', mode: 'waiting-exact-turn', turnId: 'om_turn_B' });
    await publishNewTurnCard(ds, 'om_turn_C', 'om_card_C');
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_C', mode: 'waiting-exact-turn', turnId: 'om_turn_C' });
    updateMessageMock.mockClear();

    frame(worker, 'img_A_on_C', 10, 'om_turn_A');
    await flush();
    identity(worker, 11, 'om_turn_B'); // B starts at rev 11 (> both "min" values)
    frame(worker, 'img_B_on_C', 11, 'om_turn_B');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(ds.waitingTurnPreview).toMatchObject({ imageKey: 'img_B_on_C', turnId: 'om_turn_B' });
    expect(updateMessageMock.mock.calls.map(call => JSON.parse(String(call[2]))))
      .toEqual([
        expect.objectContaining({ status: 'working', imageKey: 'img_A_on_C' }),
        expect.objectContaining({ status: 'working', imageKey: 'img_B_on_C' }),
      ]);
    expect(ds.streamCardDisplayTarget?.mode).toBe('waiting-exact-turn');

    identity(worker, 12, 'om_turn_C');
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_C', mode: 'follow-live' });
    frame(worker, 'img_C', 12, 'om_turn_C');
    await flush();
    expect(ds.currentImageKey).toBe('img_C');
    // Activation removes the predecessor preview immediately; the accepted
    // frame then adds the new turn's image in a second serialized PATCH.
    expect(patchedIds()).toEqual(['om_card_C', 'om_card_C', 'om_card_C', 'om_card_C']);
  });

  it('seq 2b: a new-turn card whose turn is already being captured follows live at once', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 3, 'om_turn_B'); // worker wrote B before the card POST committed
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B', mode: 'follow-live', turnId: 'om_turn_B' });
    frame(worker, 'img_B', 3, 'om_turn_B');
    await flush();
    expect(ds.currentImageKey).toBe('img_B');
  });

  it('keeps the legacy presentation while isolating the waiting preview', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();

    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    const postedCards = sessionReplyMock.mock.calls
      .map(call => JSON.parse(String(call[1])))
      .filter(card => card?.type === 'streaming');
    expect(postedCards.at(-1)).toMatchObject({ status: 'starting' });

    updateMessageMock.mockClear();
    frame(worker, 'img_turn_A_preview', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(ds.waitingTurnPreview).toMatchObject({
      imageKey: 'img_turn_A_preview', turnId: 'om_turn_A',
    });
    expect(JSON.parse(String(updateMessageMock.mock.calls.at(-1)?.[2])))
      .toMatchObject({ status: 'working', imageKey: 'img_turn_A_preview' });

    updateMessageMock.mockClear();
    // The predecessor may have settled idle just before B becomes the producer;
    // activation still means B is now running, not awaiting input.
    ds.lastScreenStatus = 'idle';
    identity(worker, 2, 'om_turn_B');
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({
      messageId: 'om_card_B', mode: 'follow-live', turnId: 'om_turn_B',
    });
    expect(ds.waitingTurnPreview).toBeUndefined();
    expect(updateMessageMock).toHaveBeenCalled();
    const activated = JSON.parse(String(updateMessageMock.mock.calls.at(-1)?.[2]));
    expect(activated).toMatchObject({ status: 'working' });
  });

  it('seq 2c: a re-posted card for the same turn does not inherit the previous card\'s match; a POST failure keeps the old card\'s own target', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    const waitingB = ds.streamCardDisplayTarget;
    // /card while B is still waiting: the copy re-evaluates for B (still waiting).
    sessionReplyMock.mockResolvedValueOnce('om_card_B2');
    expect(await postFreshStreamingCard(ds, sessionReplyMock as any)).toBe(true);
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B2', mode: 'waiting-exact-turn', turnId: 'om_turn_B' });
    expect(ds.streamCardDisplayTarget!.publication).not.toBe(waitingB!.publication);
    // A failed POST leaves the current card and its target untouched.
    const before = ds.streamCardDisplayTarget;
    sessionReplyMock.mockRejectedValueOnce(new Error('post failed'));
    expect(await postFreshStreamingCard(ds, sessionReplyMock as any)).toBe(false);
    expect(ds.streamCardId).toBe('om_card_B2');
    expect(ds.streamCardDisplayTarget).toBe(before);
    frame(worker, 'img_A_on_B2', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
  });

  it('seq 3: after the card matched, HTTP D and raw R real writes (no input ACK) advance identity and display', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    frame(worker, 'img_A', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_A');
    identity(worker, 2, 'trg_http_D'); // HTTP/async turn write; currentTurnId stays om_turn_A
    frame(worker, 'img_D', 2, 'trg_http_D');
    await flush();
    expect(ds.currentTurnId).toBe('om_turn_A');
    expect(ds.currentImageKey).toBe('img_D');
    identity(worker, 3, 'om_raw_compact'); // raw input write, never ACKed
    frame(worker, 'img_R', 3, 'om_raw_compact');
    await flush();
    expect(ds.currentImageKey).toBe('img_R');
    expect(patchedIds()).toEqual(['om_card_A', 'om_card_A', 'om_card_A']);
  });

  it('seq 4: initial empty snapshot on a restored card follows live; a pending-T card waits for T', async () => {
    const { ds, worker } = liveDs({ currentTurnId: undefined });
    identity(worker, 0); // initial (undefined, undefined) snapshot
    frame(worker, 'img_idle_restored', 0);
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 0 });
    expect(ds.currentImageKey).toBe('img_idle_restored');

    await publishNewTurnCard(ds, 'om_turn_T', 'om_card_T');
    expect(ds.streamCardDisplayTarget?.mode).toBe('waiting-exact-turn');
    frame(worker, 'img_idle_on_T', 0);
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    identity(worker, 1, 'om_turn_T');
    frame(worker, 'img_T', 1, 'om_turn_T');
    await flush();
    expect(ds.currentImageKey).toBe('img_T');
  });

  it('seq 4b: a ready-restored existing card follows live (never bound to a past turn)', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      streamCardPending: false, streamCardId: 'om_persisted', streamCardNonce: 'nonce_p', worker,
      displayMode: 'screenshot', currentTurnId: 'om_turn_old',
    });
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'capture_identity', revision: 0 });
    worker.emit('message', { type: 'ready', port: 9999, token: 'tok' });
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_persisted', mode: 'follow-live' });
    expect(ds.streamCardDisplayTarget?.turnId).toBeUndefined();
  });

  it('seq 5: out-of-order, same-revision-different-tuple, unknown future, downgrade and foreign-generation frames are rejected', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 3, 'om_turn_A');
    identity(worker, 2, 'om_turn_B'); // older revision: ignored
    identity(worker, 3, 'om_turn_X'); // same revision, different tuple: ignored
    identity(worker, 3, 'om_turn_A'); // identical: idempotent
    identity(worker, -1, 'om_turn_Y'); // invalid
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 3, turnId: 'om_turn_A' });
    expect(ds.captureIdentity?.dispatchAttempt).toBeUndefined();

    frame(worker, 'img_future', 4, 'om_turn_A'); // unobserved higher revision
    frame(worker, 'img_tuple', 3, 'om_turn_A', 1); // same rev, attempt differs (undefined is meaningful)
    frame(worker, 'img_old_rev', 2, 'om_turn_A');
    frame(worker, 'img_downgrade', undefined, 'om_turn_A'); // generation already speaks the protocol
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();

    // A new worker generation: the previous generation's high revision is void.
    const worker2 = makeFakeWorker();
    ds.worker = worker2;
    setupActiveWorkerHandlers(ds, worker2);
    frame(worker2, 'img_gen2_unannounced', 3, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    identity(worker2, 0, 'om_turn_A');
    frame(worker2, 'img_gen2', 0, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_gen2');
    // Old worker's late messages cannot touch the new generation.
    identity(worker, 9, 'om_turn_Z');
    frame(worker, 'img_stale_worker', 9, 'om_turn_Z');
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 0, turnId: 'om_turn_A' });
    expect(ds.currentImageKey).toBe('img_gen2');
  });

  it('seq 5b: a pre-protocol worker keeps the conservative legacy path, but a waiting card needs a positive match', async () => {
    const { ds, worker } = liveDs();
    frame(worker, 'img_legacy_A', undefined, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_legacy_A');
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    frame(worker, 'img_legacy_untagged', undefined); // undefined cannot match B
    frame(worker, 'img_legacy_other', undefined, 'om_turn_Q'); // "not A" is not "is B"
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    frame(worker, 'img_legacy_B', undefined, 'om_turn_B');
    await flush();
    expect(ds.currentImageKey).toBe('img_legacy_B');
  });

  it('seq 6: a suppressed managed T/attempt2 never reaches cache, callback or PATCH — new protocol or legacy with missing fields', async () => {
    const { ds, worker } = liveDs({
      currentTurnId: 'om_public_prior',
      suppressedFinalOutputTurns: new Map([['trg_managed_T', 2]]),
    } as Partial<DaemonSession>);
    worker.emit('message', {
      type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'cap',
      turnId: 'trg_managed_T', dispatchAttempt: 2,
    });
    // Legacy worker: missing turn, and missing attempt.
    frame(worker, 'img_legacy_no_turn', undefined);
    frame(worker, 'img_legacy_no_attempt', undefined, 'trg_managed_T');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    // New protocol, full tuple.
    identity(worker, 1, 'trg_managed_T', 2);
    frame(worker, 'img_new_protocol', 1, 'trg_managed_T', 2);
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(updateMessageMock).not.toHaveBeenCalled();
    expect(displayableStreamingCardImageKey(ds)).toBeUndefined();
  });

  it('seq 6b: filling a missing attempt never splices one source\'s turn with another\'s attempt', async () => {
    const { ds, worker } = liveDs({
      suppressedFinalOutputTurns: new Map([['om_turn_A', 2]]),
    } as Partial<DaemonSession>);
    // The live managed origin is for a DIFFERENT turn (B/attempt 2). A legacy
    // frame for A without attempt must not borrow B's attempt (which would make
    // A look like suppressed replay A/2 — or, conversely, launder it).
    worker.emit('message', {
      type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'cap',
      turnId: 'om_turn_B', dispatchAttempt: 2,
    });
    frame(worker, 'img_A_no_attempt', undefined, 'om_turn_A');
    await flush();
    // A with unknown attempt is not provably replay A/2 → accepted (ordinary).
    expect(ds.currentImageKey).toBe('img_A_no_attempt');
  });

  it('seq 7: clearing a suppressed tuple to (undefined, undefined) does not launder its pixels as public idle', async () => {
    const { ds, worker } = liveDs({
      silentScheduledTurns: new Map([['sch_silent', Date.now()]]),
    });
    identity(worker, 1, 'sch_silent');
    identity(worker, 2); // CLI exit / clear: tuple empty, pixels still the silent turn's
    frame(worker, 'img_private_after_clear', 2);
    await flush();
    expect(ds.captureIdentity).toMatchObject({ revision: 2, lastSource: { turnId: 'sch_silent' } });
    expect(ds.currentImageKey).toBeUndefined();
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(false);
    // A new public write makes frames displayable again.
    identity(worker, 3, 'om_turn_public');
    frame(worker, 'img_public', 3, 'om_turn_public');
    await flush();
    expect(ds.currentImageKey).toBe('img_public');
  });

  it('R3 P1-1: suppressed-source evidence outlives the worker generation (new-protocol AND legacy replacement)', async () => {
    for (const replacementAnnounces of [true, false]) {
      vi.clearAllMocks();
      const { ds, worker } = liveDs({
        currentTurnId: 'om_public_prior',
        silentScheduledTurns: new Map([['sch_private', Date.now()]]),
      });
      identity(worker, 3, 'sch_private');
      identity(worker, 4); // cleared, pixels remain
      await flush();
      expect(ds.retainedCaptureSource).toEqual({ turnId: 'sch_private' });

      const replacement = makeFakeWorker();
      ds.worker = replacement;
      setupActiveWorkerHandlers(ds, replacement);
      if (replacementAnnounces) identity(replacement, 0);
      frame(replacement, 'img_retained', replacementAnnounces ? 0 : undefined);
      await flush();
      expect(ds.currentImageKey, `announces=${replacementAnnounces}`).toBeUndefined();
      expect(updateMessageMock).not.toHaveBeenCalled();
      expect(canExpectFreshStreamingScreenshot(ds)).toBe(false);
      // Evidence restricts display only: the replacement's own public write
      // replaces it and frames flow again.
      if (replacementAnnounces) {
        identity(replacement, 1, 'om_public_new');
        frame(replacement, 'img_public_new', 1, 'om_public_new');
      } else {
        frame(replacement, 'img_public_new', undefined, 'om_public_new');
      }
      await flush();
      expect(ds.currentImageKey).toBe('img_public_new');
    }
  });

  it('R3 P1-2: a waiting target persists while the runtime card id is absent, for both cache writes and cached rendering', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    frame(worker, 'img_A', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_A');
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    ds.streamCardId = undefined; // reference temporarily lost; proof + target remain
    frame(worker, 'img_A_while_missing', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    // A source-less durable cache cannot replace the separately verified
    // predecessor preview while waiting for B.
    ds.currentImageKey = 'img_sourceless';
    ds.currentImageSource = undefined;
    expect(displayableStreamingCardImageKey(ds)).toBe('img_A_while_missing');
    ds.currentImageKey = undefined;
    // B's own frame still lands once the card is current again.
    ds.streamCardId = 'om_card_B';
    identity(worker, 2, 'om_turn_B');
    frame(worker, 'img_B', 2, 'om_turn_B');
    await flush();
    expect(ds.currentImageKey).toBe('img_B');
    expect(displayableStreamingCardImageKey(ds)).toBe('img_B');
  });

  it('R3 P1-2b: a withdrawn or replaced old target is cleared and never constrains a different card', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    // The withdrawn-card path clears its own target.
    const { forgetStreamCardDisplayTarget } = await import('../src/core/worker-pool.js');
    forgetStreamCardDisplayTarget(ds, 'om_card_B');
    ds.streamCardId = undefined;
    expect(ds.streamCardDisplayTarget).toBeUndefined();
    // A different real card with no recorded target follows live.
    ds.streamCardId = 'om_card_other';
    frame(worker, 'img_A_other', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBe('img_A_other');
  });

  it('R4 #1: a waiting target stays in force through a manual re-send POST window (and a failed POST keeps it)', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    // Held manual re-send: sentinel set, streamCardPending false.
    let resolveManual!: (id: string) => void;
    const manualReply = vi.fn(() => new Promise<string>(resolve => { resolveManual = resolve; }));
    const manualPost = postFreshStreamingCard(ds, manualReply as any);
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);
    expect(ds.streamCardPending).toBe(false);
    frame(worker, 'img_A_during_repost', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    resolveManual('om_card_B2');
    expect(await manualPost).toBe(true);
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B2', mode: 'waiting-exact-turn', turnId: 'om_turn_B' });
    // A failed re-send rolls back to B2 and keeps B2's own target.
    sessionReplyMock.mockRejectedValueOnce(new Error('post failed'));
    const before = ds.streamCardDisplayTarget;
    expect(await postFreshStreamingCard(ds, sessionReplyMock as any)).toBe(false);
    expect(ds.streamCardId).toBe('om_card_B2');
    expect(ds.streamCardDisplayTarget).toBe(before);
    frame(worker, 'img_A_after_failed_repost', 1, 'om_turn_A');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    // B's own write still unlocks the re-sent card.
    identity(worker, 2, 'om_turn_B');
    frame(worker, 'img_B', 2, 'om_turn_B');
    await flush();
    expect(ds.currentImageKey).toBe('img_B');
    expect(patchedIds().at(-1)).toBe('om_card_B2');
  });

  it('R4 #2: retained evidence is released only by an ACCEPTED verified public frame; source-less and rejected frames keep it', async () => {
    const { ds, worker } = liveDs({
      currentTurnId: 'om_public_prior',
      silentScheduledTurns: new Map([['sch_private', Date.now()]]),
    });
    identity(worker, 3, 'sch_private');
    identity(worker, 4);
    await flush();
    const replacement = makeFakeWorker();
    ds.worker = replacement;
    setupActiveWorkerHandlers(ds, replacement); // legacy: never sends capture_identity
    // Source-less legacy frame: rejected, evidence kept.
    frame(replacement, 'img_untagged');
    // Tagged frame from a (different) suppressed source: rejected, evidence kept.
    frame(replacement, 'img_tagged_private', undefined, 'sch_private');
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(ds.retainedCaptureSource).toEqual({ turnId: 'sch_private' });
    expect(displayableStreamingCardImageKey(ds)).toBeUndefined();
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(false);
    // Verified public frame: accepted into cache AND consistently displayable.
    frame(replacement, 'img_public_new', undefined, 'om_public_new');
    await flush();
    expect(ds.currentImageKey).toBe('img_public_new');
    expect(ds.retainedCaptureSource).toEqual({ turnId: 'om_public_new' });
    expect(displayableStreamingCardImageKey(ds)).toBe('img_public_new');
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(true);
  });

  it('R5 #1: a legacy worker\'s live private origin is a known source even against a differently tagged frame; a live public origin still releases', async () => {
    const { ds, worker } = liveDs({
      currentTurnId: 'om_public_A',
      silentScheduledTurns: new Map([['sch_private_S', Date.now()]]),
    });
    identity(worker, 3, 'sch_private_S');
    identity(worker, 4);
    await flush();
    const replacement = makeFakeWorker();
    ds.worker = replacement;
    setupActiveWorkerHandlers(ds, replacement); // legacy
    replacement.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'c1', turnId: 'sch_private_S' });
    frame(replacement, 'img_old_public_A', undefined, 'om_public_A'); // conflicting old tag
    await flush();
    expect(ds.currentImageKey).toBeUndefined();
    expect(ds.retainedCaptureSource).toEqual({ turnId: 'sch_private_S' });
    expect(displayableStreamingCardImageKey(ds)).toBeUndefined();
    // The current worker genuinely switches to public P: matching frame releases.
    replacement.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'c2', turnId: 'om_public_P' });
    frame(replacement, 'img_P', undefined, 'om_public_P');
    await flush();
    expect(ds.currentImageKey).toBe('img_P');
    expect(ds.retainedCaptureSource).toEqual({ turnId: 'om_public_P' });
    // New protocol unchanged: identity decides, a foreign stale origin is not spliced in.
    const w3 = makeFakeWorker();
    ds.worker = w3;
    setupActiveWorkerHandlers(ds, w3);
    w3.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'c3', turnId: 'sch_private_S' });
    identity(w3, 0, 'om_public_Q');
    frame(w3, 'img_Q', 0, 'om_public_Q');
    await flush();
    expect(ds.currentImageKey).toBe('img_Q');
  });

  it('R5 #2: B activation during a held re-send is kept on rollback, and a successful re-send does not re-wait for an activated turn', async () => {
    // Failure path (both orders of D vs rollback are covered by Alex's port).
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    let resolveHeld!: (id: string) => void;
    const held = vi.fn(() => new Promise<string>(resolve => { resolveHeld = resolve; }));
    const repost = postFreshStreamingCard(ds, held as any);
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);
    identity(worker, 2, 'om_turn_B'); // B starts in the window
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B', mode: 'follow-live' });
    identity(worker, 3, 'trg_http_D');
    await flush();
    // Success path: the copy follows live (B was activated), so D lands on it.
    resolveHeld('om_card_B2');
    expect(await repost).toBe(true);
    await flush();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B2', mode: 'follow-live' });
    frame(worker, 'img_D', 3, 'trg_http_D');
    await flush();
    expect(ds.currentImageKey).toBe('img_D');
    expect(patchedIds().at(-1)).toBe('om_card_B2');
  });

  it('R5 #2b: a re-send of a card still waiting (no activation in the window) still re-waits, and an unrelated new-turn card binds its own target', async () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    await flush();
    await publishNewTurnCard(ds, 'om_turn_B', 'om_card_B');
    sessionReplyMock.mockResolvedValueOnce('om_card_B2');
    expect(await postFreshStreamingCard(ds, sessionReplyMock as any)).toBe(true);
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_B2', mode: 'waiting-exact-turn', turnId: 'om_turn_B' });
    // An unrelated new-turn card C never inherits B's state.
    await publishNewTurnCard(ds, 'om_turn_C', 'om_card_C');
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: 'om_card_C', mode: 'waiting-exact-turn', turnId: 'om_turn_C' });
    identity(worker, 2, 'om_turn_B'); // B activates late: C keeps waiting for C
    await flush();
    expect(ds.streamCardDisplayTarget?.mode).toBe('waiting-exact-turn');
  });

  it('seq 7b: commitCaptureIdentity is synchronous — a frame emitted right after its identity in the same tick is accepted', () => {
    const { ds, worker } = liveDs();
    identity(worker, 1, 'om_turn_A');
    expect(ds.captureIdentity).toMatchObject({ revision: 1, turnId: 'om_turn_A' });
    expect(commitCaptureIdentity(ds, ds.workerGeneration!, { revision: 1, turnId: 'om_turn_A' })).toBe(true);
    expect(commitCaptureIdentity(ds, ds.workerGeneration!, { revision: 1, turnId: 'om_turn_B' })).toBe(false);
    expect(commitCaptureIdentity(ds, ds.workerGeneration!, { revision: 1.5 })).toBe(false);
  });
});

// ─── Ported from Alex's R2 review (producer semantics), fixtures adjusted ─
// capture_identity establishes the real capture identity; the original ACK
// events are kept as distractors.

describe('R2 producer semantics acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_fresh'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
  });
  function start() {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_a_card', currentTurnId: 'om_a', scope: 'chat' } as Partial<DaemonSession>);
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'capture_identity', revision: 1, turnId: 'om_a' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_a' });
    return { ds, worker };
  }
  it('R2 producer acceptance: Claude queue commit B does not mean A stopped producing frames', async () => {
    const { ds, worker } = start();
    ds.currentTurnId = 'om_b';
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_b' }); // enqueue-only ACK (distractor)
    await flush(); updateMessageMock.mockClear();
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_a_running', status: 'working', turnId: 'om_a', captureRevision: 1 });
    await flush();
    expect(ds.currentImageKey).toBe('img_a_running');
    expect(updateMessageMock).toHaveBeenCalled();
  });
  it('R2 producer acceptance: a raw command changes worker capture turn without sending turn_input_committed', async () => {
    const { ds, worker } = start();
    worker.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'raw_cap', turnId: 'om_raw_compact' });
    worker.emit('message', { type: 'capture_identity', revision: 2, turnId: 'om_raw_compact' }); // raw write, no ACK
    await flush(); updateMessageMock.mockClear();
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_raw_result', status: 'idle', turnId: 'om_raw_compact', captureRevision: 2 });
    await flush();
    expect(ds.currentImageKey).toBe('img_raw_result');
    expect(updateMessageMock).toHaveBeenCalled();
  });
});

// ─── Ported verbatim from Alex's R4 review ────────────────────────────────

describe('R4 retained source narrow acceptance', () => {
  it('R4 release: accepted public frame from legacy replacement must also be renderable after old suppressed source', async () => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_unused'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const oldWorker = makeFakeWorker();
    const ds = makeDs({ worker: oldWorker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_visible', currentTurnId: 'om_public_prior', silentScheduledTurns: new Map([['sch_private', Date.now()]]) });
    setupActiveWorkerHandlers(ds, oldWorker);
    oldWorker.emit('message', { type: 'capture_identity', revision: 3, turnId: 'sch_private' });
    oldWorker.emit('message', { type: 'capture_identity', revision: 4 });
    await flush();
    const replacement = makeFakeWorker(); ds.worker = replacement;
    setupActiveWorkerHandlers(ds, replacement);
    replacement.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_public_new', status: 'idle', turnId: 'om_public_new' });
    await flush();
    expect(ds.currentImageKey).toBe('img_public_new');
    const { displayableStreamingCardImageKey, canExpectFreshStreamingScreenshot } = await import('../src/core/worker-pool.js');
    expect(displayableStreamingCardImageKey(ds)).toBe('img_public_new');
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(true);
  });
});

// ─── Ported from Alex's R5 review (bodies verbatim; control wrapped in describe) ─

describe('R5 retained source live contradiction acceptance', () => {
  it('R5 live source: an old public tag cannot release a current legacy private origin and admit subsequent untagged private pixels', async () => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_unused'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const oldWorker = makeFakeWorker();
    const ds = makeDs({ worker: oldWorker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_visible', currentTurnId: 'om_public_A', silentScheduledTurns: new Map([['sch_private_S', Date.now()]]) });
    setupActiveWorkerHandlers(ds, oldWorker);
    oldWorker.emit('message', { type: 'capture_identity', revision: 3, turnId: 'sch_private_S' });
    oldWorker.emit('message', { type: 'capture_identity', revision: 4 });
    await flush();
    const replacement = makeFakeWorker(); ds.worker = replacement;
    setupActiveWorkerHandlers(ds, replacement); // legacy, no capture_identity
    // Current-generation origin positively identifies the terminal producer S.
    replacement.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'current-private-origin', turnId: 'sch_private_S' });
    await flush();
    expect(ds.managedTurnOrigin?.turnId).toBe('sch_private_S');
    replacement.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_old_public_A', status: 'working', turnId: 'om_public_A' });
    await flush();
    // After this tag, an untagged frame still must be judged against the live
    // private source, not against public A left in retainedCaptureSource.
    replacement.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_current_private_pixels', status: 'idle' });
    await flush();
    expect({ retained: ds.retainedCaptureSource, currentOrigin: ds.managedTurnOrigin?.turnId, cache: ds.currentImageKey }).toEqual({ retained: { turnId: 'sch_private_S' }, currentOrigin: 'sch_private_S', cache: undefined });
    expect(updateMessageMock.mock.calls.map(c => c[2])).not.toContainEqual(expect.stringContaining('img_current_private_pixels'));
  });
});


describe('R5 retained source live contradiction acceptance (control)', () => {
  it('R5 live source: legitimate new public origin and matching frame release private evidence', async () => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_unused'), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerReady: true, displayMode: 'screenshot', streamCardId: 'om_visible', currentTurnId: 'om_public_prior', silentScheduledTurns: new Map([['sch_private_S', Date.now()]]), retainedCaptureSource: { turnId: 'sch_private_S' } } as any);
    setupActiveWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'private_origin', turnId: 'sch_private_S' });
    worker.emit('message', { type: 'managed_turn_origin', sessionId: ds.session.sessionId, capability: 'public_origin', turnId: 'om_new_public_P' });
    await flush();
    expect(ds.managedTurnOrigin?.turnId).toBe('om_new_public_P');
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_new_public_P', status: 'working', turnId: 'om_new_public_P' });
    await flush();
    const { displayableStreamingCardImageKey, canExpectFreshStreamingScreenshot } = await import('../src/core/worker-pool.js');
    expect(ds.retainedCaptureSource).toEqual({ turnId: 'om_new_public_P' });
    expect(displayableStreamingCardImageKey(ds)).toBe('img_new_public_P');
    expect(canExpectFreshStreamingScreenshot(ds)).toBe(true);
  });
});

describe('managed resume-import adoption handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getBotMock.mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'traex' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_unused'),
      getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
    });
    setActiveSessionsRegistry(new Map());
  });

  const adoptedFrom = {
    source: 'tmux' as const, tmuxTarget: 'old:0.0', cliId: 'traex' as const,
    sessionId: 'native-a', cwd: '/repo',
  };

  function makeImportDs(worker: any) {
    return makeDs({
      worker,
      adoptedFrom,
      confirmedTraeHome: '/old/trae',
      initConfig: { cliId: 'traex', cliSessionId: 'native-a', adoptMode: true } as any,
      session: {
        ...makeDs().session,
        cliId: 'traex', cliSessionId: 'native-b', adoptedFrom,
        projectImportSource: 'resume_import',
      } as any,
    });
  }

  function authorizeManagedReplacement(ds: DaemonSession): void {
    ds.session.pendingSharedResumeImport = 'native-b';
    ds.session.pendingSharedResumeImportGeneration = ds.workerGeneration;
    ds.initConfig = {
      ...ds.initConfig, adoptMode: false, allowSharedResumeImport: true, cliSessionId: 'native-b',
    } as any;
  }

  it('clears adoption when the authorized managed replacement is ready', async () => {
    const worker = makeFakeWorker();
    const ds = makeImportDs(worker);
    setupActiveWorkerHandlers(ds, worker);
    authorizeManagedReplacement(ds);

    worker.emit('message', { type: 'ready', persistentReattach: false, traeHome: '/new/trae' });
    await flush();

    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
    expect(ds.initConfig?.adoptMode).toBe(false);
    expect(ds.confirmedTraeHome).toBe('/new/trae');
    expect(vi.mocked(buildStreamingCard)).toHaveBeenCalled();
    expect(vi.mocked(buildStreamingCard).mock.calls.at(-1)?.[10]).toBe(false);
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('clears adoption on ready after the native-id receipt consumed the import intent', async () => {
    const worker = makeFakeWorker();
    const ds = makeImportDs(worker);
    setupActiveWorkerHandlers(ds, worker);
    authorizeManagedReplacement(ds);

    worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-b' });
    await flush();
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    worker.emit('message', { type: 'ready', persistentReattach: false, traeHome: '/new/trae' });
    await flush();

    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
  });

  it('keeps persistent ready atomic before and after the authorized native-id receipt', async () => {
    const worker = makeFakeWorker();
    const ds = makeImportDs(worker);
    setupActiveWorkerHandlers(ds, worker);
    authorizeManagedReplacement(ds);
    ds.session.pendingSharedResumeImportPrevious = {
      workingDir: '/repo', cliSessionId: 'native-a', adoptedFrom, title: 'A', hasHistory: true,
    };

    worker.emit('message', { type: 'ready', persistentReattach: true, traeHome: '/old/trae' });
    await flush();
    expect(ds.session.pendingSharedResumeImport).toBe('native-b');
    expect(ds.session.pendingSharedResumeImportPrevious).toBeDefined();
    expect(ds.session.adoptedFrom).toEqual(adoptedFrom);
    expect(ds.initConfig?.allowSharedResumeImport).toBe(true);

    worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-b' });
    await flush();
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();

    worker.emit('message', { type: 'ready', persistentReattach: true, traeHome: '/new/trae' });
    await flush();
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.cliSessionId).toBe('native-b');
  });

  it('keeps adoption for persistent reattach and for an old deferred worker ready', async () => {
    for (const persistentReattach of [true, false]) {
      const worker = makeFakeWorker();
      const ds = makeImportDs(worker);
      ds.session.pendingSharedResumeImport = 'native-b';
      ds.session.pendingSharedResumeImportGeneration = undefined;
      setupActiveWorkerHandlers(ds, worker);

      worker.emit('message', { type: 'ready', persistentReattach, traeHome: '/old/trae' });
      await flush();

      expect(ds.adoptedFrom).toEqual(adoptedFrom);
      expect(ds.session.adoptedFrom).toEqual(adoptedFrom);
      expect(ds.initConfig?.adoptMode).toBe(true);
      expect(ds.session.pendingSharedResumeImport).toBe('native-b');
    }
  });
});
