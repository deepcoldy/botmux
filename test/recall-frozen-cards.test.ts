// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
// 本文件有用例往 homedir()/.claude/projects 下写 Claude 会话转录；2026-11-06 一次绕过 setupFiles
// 的全量运行里，这份转录落进了真实的 ~/.claude/projects。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { pendingStartingCardPublication } from '../src/core/starting-card-publication.js';
/**
 * Unit tests for recallFrozenCards (worker-pool.ts).
 *
 * Verifies the helper that wipes previous turns' streaming cards once a new
 * card becomes the active one — the "auto-recall" feature that keeps long
 * threads from filling up with stale interactive cards.
 *
 * Run:  pnpm vitest run test/recall-frozen-cards.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DaemonSession, FrozenCard } from '../src/core/types.js';
import { activeSessionKey, sessionAnchorId, sessionKey } from '../src/core/types.js';
import { setTerminalProxyPort } from '../src/core/terminal-url.js';
import { config } from '../src/config.js';
import { GROUP_CONTEXT_SETTINGS_FILE_ENV, setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { t } from '../src/i18n/index.js';

// ─── Mocks ─────────────────────────────────────────────────────────────────

const { loggerWarnMock, loggerDebugMock, updateTurnReplyCardMock } = vi.hoisted(() => ({
  loggerWarnMock: vi.fn(),
  loggerDebugMock: vi.fn(),
  updateTurnReplyCardMock: vi.fn(async () => ({ messageId: 'om_placeholder' })),
}));

const deleteMessageMock = vi.fn(async (_appId: string, _messageId: string) => {});
const updateMessageMock = vi.fn(async (_appId: string, _messageId: string, _json: string) => {});
const pinMessageMock = vi.fn(async (appId: string, messageId: string) => ({
  messageId, operatorId: appId, operatorIdType: 'app_id',
}));
const unpinMessageMock = vi.fn(async (_appId: string, _messageId: string) => true);
const saveFrozenCardsMock = vi.fn();
const loadFrozenCardsMock = vi.fn(() => new Map<string, FrozenCard>());
const persistStreamCardStateMock = vi.fn();

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  class MessageUpdateExpiredError extends Error {
    constructor(id: string) { super(`expired: ${id}`); this.name = 'MessageUpdateExpiredError'; }
  }
  return {
    updateMessage: (...args: any[]) => updateMessageMock(args[0], args[1], args[2]),
    deleteMessage: (...args: any[]) => deleteMessageMock(args[0], args[1]),
    pinMessage: (...args: any[]) => pinMessageMock(args[0], args[1]),
    unpinMessage: (...args: any[]) => unpinMessageMock(args[0], args[1]),
    MessageWithdrawnError,
    MessageUpdateExpiredError,
  };
});

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: (...args: any[]) => loadFrozenCardsMock(...args),
  saveFrozenCards: (...args: any[]) => saveFrozenCardsMock(...args),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: loggerWarnMock, debug: loggerDebugMock, error: vi.fn() },
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/core/turn-reply-card.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/turn-reply-card.js')>();
  return {
    ...actual,
    updateTurnReplyCard: (...args: Parameters<typeof actual.updateTurnReplyCard>) => updateTurnReplyCardMock(...args),
  };
});

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', cliId: 'claude-code' },
  })),
  getAllBots: vi.fn(() => []),
  getBotBrand: vi.fn(() => 'feishu'),
  resolveBrandLabel: vi.fn(() => ''),
  // Streaming-card usage gate reads this; 'streaming' lets the snapshot flow
  // (the reader then finds no transcript → empty snapshot, asserted below).
  resolveUsageDisplay: vi.fn(() => 'streaming'),
  // Sibling per-bot display gate read by the same usage snapshot reader;
  // default ON keeps 5h/7d quota segments in the synthesized snapshot.
  resolveShowUsageQuota: vi.fn(() => true),
}));

vi.mock('../src/config.js', () => ({
  config: { web: { externalHost: 'localhost' }, session: { dataDir: '/tmp' } },
}));

vi.mock('../src/global-config.js', () => ({
  isRemoteAccessEnabled: vi.fn(() => false),
  // substituteCardControlFor resolves the machine-wide personal-substitute
  // snapshot; an empty document keeps the legacy per-bot path in these tests.
  readGlobalConfig: vi.fn(() => ({})),
  readGlobalConfigBestEffort: vi.fn(() => ({})),
}));

vi.mock('../src/platform/binding.js', () => ({
  platformMachineBaseUrl: vi.fn(() => null),
  publicReverseProxyBaseUrl: vi.fn(() => null),
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  getSession: vi.fn(),
  readSessionsByRoots: vi.fn(() => []),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', () => ({
  ensureSessionWhiteboard: vi.fn(),
  persistStreamCardState: (...args: any[]) => persistStreamCardStateMock(...args),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(),
}));

vi.mock('../src/skills/installer.js', () => ({
  ensureSkills: vi.fn(),
}));

vi.mock('../src/adapters/cli/registry.js', () => ({
  createCliAdapterSync: vi.fn(),
}));

vi.mock('../src/adapters/cli/claude-code.js', () => ({
  claudeJsonlPathForSession: vi.fn(),
}));

vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class {},
}));

// ─── Imports under test ────────────────────────────────────────────────────

import {
  recallFrozenCards,
  parkStreamCard,
  postFreshStreamingCard,
  postTurnStartingCard,
  releaseDeferredUnifiedReplyCard,
  unifiedReplyTurnNotCapturing,
  setActiveSessionsRegistry,
  restoreUsageLimitRuntimeState,
  scheduleCardPatch,
  usageRefreshShouldRun,
  refreshStreamingCardUsage,
  syncUsageRefreshTimer,
  USAGE_REFRESH_INTERVAL_MS,
  canRestoreStreamingCardIdentity,
  restoreStreamingCardIdentityFromProof,
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { replyCardModeFor } from '../src/core/turn-reply-card.js';
import { MessageWithdrawnError, MessageUpdateExpiredError } from '../src/im/lark/client.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { getBot, resolveUsageDisplay } from '../src/bot-registry.js';

// 转录路径由 homedir() 推导：HOME 不在本文件的测试围栏内就拒绝加载，一个文件都不写。
if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: HOME ${homedir()} is not inside the test fence`);
}

const buildStreamingCardMock = buildStreamingCard as ReturnType<typeof vi.fn>;
const getBotMock = getBot as ReturnType<typeof vi.fn>;
const resolveUsageDisplayMock = resolveUsageDisplay as ReturnType<typeof vi.fn>;

// ─── Helpers ───────────────────────────────────────────────────────────────

const APP_ID = 'app_test';
const SESSION_ID = 'sess-recall-test';

function makeFrozen(messageId: string, overrides: Partial<FrozenCard> = {}): FrozenCard {
  return {
    messageId,
    content: 'snapshot',
    title: 'Turn',
    displayMode: 'hidden',
    ...overrides,
  };
}

function makeDs(frozenCards?: Map<string, FrozenCard>): DaemonSession {
  return {
    session: {
      sessionId: SESSION_ID,
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 't',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: 'oc_chat',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    frozenCards,
  };
}

function activate(ds: DaemonSession): void {
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
}

let replyCardTestDir: string;

beforeEach(() => {
  replyCardTestDir = mkdtempSync(join(tmpdir(), 'recall-reply-cards-'));
  config.session.dataDir = replyCardTestDir;
  vi.stubEnv(GROUP_CONTEXT_SETTINGS_FILE_ENV, join(replyCardTestDir, 'group-context-settings.json'));
  deleteMessageMock.mockClear();
  updateMessageMock.mockReset();
  updateMessageMock.mockResolvedValue(undefined);
  pinMessageMock.mockReset();
  pinMessageMock.mockImplementation(async (appId: string, messageId: string) => ({
    messageId, operatorId: appId, operatorIdType: 'app_id',
  }));
  unpinMessageMock.mockReset();
  unpinMessageMock.mockResolvedValue(true);
  saveFrozenCardsMock.mockClear();
  loadFrozenCardsMock.mockReset();
  loadFrozenCardsMock.mockReturnValue(new Map());
  persistStreamCardStateMock.mockClear();
  loggerWarnMock.mockClear();
  loggerDebugMock.mockClear();
  updateTurnReplyCardMock.mockClear();
  buildStreamingCardMock.mockClear();
  getBotMock.mockReturnValue({
    config: { larkAppId: APP_ID, cliId: 'claude-code' },
  } as any);
  setTerminalProxyPort(8800);
  setActiveSessionsRegistry(new Map());
});

afterEach(() => {
  setActiveSessionsRegistry(undefined as any);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(replyCardTestDir, { recursive: true, force: true });
});

function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

async function drainPinQueue(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('recallFrozenCards', () => {
  it('is a no-op when frozenCards is undefined and disk is empty', async () => {
    const ds = makeDs(undefined);
    await recallFrozenCards(ds);

    expect(loadFrozenCardsMock).toHaveBeenCalledWith(SESSION_ID);
    expect(deleteMessageMock).not.toHaveBeenCalled();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
    expect(ds.frozenCards?.size).toBe(0);
  });

  it('is a no-op when in-memory frozenCards is empty', async () => {
    const ds = makeDs(new Map());
    await recallFrozenCards(ds);

    // Lazy-load short-circuited because Map exists (just empty).
    expect(loadFrozenCardsMock).not.toHaveBeenCalled();
    expect(deleteMessageMock).not.toHaveBeenCalled();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
  });

  it('deletes every frozen card via the Lark client', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_a'));
    map.set('n2', makeFrozen('om_b'));
    map.set('n3', makeFrozen('om_c'));
    const ds = makeDs(map);

    await recallFrozenCards(ds);

    expect(deleteMessageMock).toHaveBeenCalledTimes(3);
    const ids = deleteMessageMock.mock.calls.map(c => c[1]).sort();
    expect(ids).toEqual(['om_a', 'om_b', 'om_c']);
    deleteMessageMock.mock.calls.forEach(c => expect(c[0]).toBe(APP_ID));
  });

  it('repaints each frozen card to 「等待输入」 before withdrawing it', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_a'));
    map.set('n2', makeFrozen('om_b'));
    const ds = makeDs(map);

    await recallFrozenCards(ds);

    // Lark keeps a withdrawn message's last frame readable, so deleting a card
    // frozen mid-work would leave a 「工作中」 tombstone in the thread.
    expect(updateMessageMock).toHaveBeenCalledTimes(2);
    expect(updateMessageMock.mock.calls.map(c => c[1])).toEqual(['om_a', 'om_b']);
    expect(buildStreamingCardMock.mock.calls.map(c => c[5])).toEqual(['idle', 'idle']);
    // Serial, and each repaint precedes its own withdraw.
    const repaints = updateMessageMock.mock.invocationCallOrder;
    const withdrawals = deleteMessageMock.mock.invocationCallOrder;
    expect(repaints[0]).toBeLessThan(withdrawals[0]);
    expect(withdrawals[0]).toBeLessThan(repaints[1]);
    expect(repaints[1]).toBeLessThan(withdrawals[1]);
  });

  it('still withdraws a frozen card when its repaint fails', async () => {
    updateMessageMock.mockRejectedValue(new Error('expired'));
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_a'));
    map.set('n2', makeFrozen('om_b'));
    const ds = makeDs(map);

    await expect(recallFrozenCards(ds)).resolves.toEqual(['om_a', 'om_b']);
    expect(deleteMessageMock).toHaveBeenCalledTimes(2);
    expect(ds.frozenCards?.size).toBe(0);
  });

  it('does not withdraw a frozen card restored as live while its repaint is pending', async () => {
    const ds = makeDs(new Map([['old', makeFrozen('om_old')]]));
    ds.streamCardId = 'om_new';
    let release!: () => void;
    updateMessageMock.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const recalling = recallFrozenCards(ds);
    ds.streamCardId = 'om_old';
    release();
    await recalling;
    expect(deleteMessageMock).not.toHaveBeenCalled();
  });

  it('does not withdraw cards after the session object changes during repaint', async () => {
    const ds = makeDs(new Map([['old', makeFrozen('om_old')]]));
    let release!: () => void;
    updateMessageMock.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const recalling = recallFrozenCards(ds);
    ds.session = { ...ds.session };
    release();
    await recalling;
    expect(deleteMessageMock).not.toHaveBeenCalled();
  });

  it('clears the in-memory Map and persists empty state', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_a'));
    const ds = makeDs(map);

    await recallFrozenCards(ds);

    expect(ds.frozenCards?.size).toBe(0);
    expect(saveFrozenCardsMock).toHaveBeenCalledTimes(1);
    expect(saveFrozenCardsMock).toHaveBeenCalledWith(SESSION_ID, ds.frozenCards);
  });

  it('lazy-loads from disk when frozenCards is undefined', async () => {
    const onDisk = new Map<string, FrozenCard>();
    onDisk.set('persisted', makeFrozen('om_persisted'));
    loadFrozenCardsMock.mockReturnValue(onDisk);

    const ds = makeDs(undefined);
    await recallFrozenCards(ds);

    expect(loadFrozenCardsMock).toHaveBeenCalledWith(SESSION_ID);
    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_persisted');
    expect(ds.frozenCards?.size).toBe(0);
  });

  it('swallows deleteMessage rejections without throwing', async () => {
    deleteMessageMock.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_failing'));
    map.set('n2', makeFrozen('om_ok'));
    const ds = makeDs(map);

    await expect(recallFrozenCards(ds)).resolves.toEqual(['om_failing', 'om_ok']);
    expect(deleteMessageMock).toHaveBeenCalledTimes(2);
    expect(ds.frozenCards?.size).toBe(0);
  });

  it('is idempotent — second call after the first does nothing', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_only'));
    const ds = makeDs(map);

    await recallFrozenCards(ds);
    expect(deleteMessageMock).toHaveBeenCalledTimes(1);

    await recallFrozenCards(ds);
    expect(deleteMessageMock).toHaveBeenCalledTimes(1); // still 1
  });

  // ── P2 regression: never delete the live card ─────────────────────────────

  it('skips entries whose messageId equals the active streamCardId', async () => {
    // Reproduces the daemon-restart window where freeze persisted an entry
    // for the still-live card before crash. Recall must not delete it.
    const map = new Map<string, FrozenCard>();
    map.set('nonce_active', makeFrozen('om_active'));
    map.set('nonce_old', makeFrozen('om_old'));
    const ds = makeDs(map);
    ds.streamCardId = 'om_active';

    await recallFrozenCards(ds);

    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_old');
    // Active entry preserved in the Map.
    expect(ds.frozenCards?.has('nonce_active')).toBe(true);
    expect(ds.frozenCards?.has('nonce_old')).toBe(false);
  });

  it('does not persist or call deleteMessage when only the active entry exists', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('nonce_active', makeFrozen('om_active'));
    const ds = makeDs(map);
    ds.streamCardId = 'om_active';

    await recallFrozenCards(ds);

    expect(deleteMessageMock).not.toHaveBeenCalled();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
    expect(ds.frozenCards?.size).toBe(1);
  });

  it('treats CARD_POSTING_SENTINEL as no active id (deletes everything)', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('n1', makeFrozen('om_only'));
    const ds = makeDs(map);
    ds.streamCardId = '__posting__';

    await recallFrozenCards(ds);

    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_only');
  });

  it('withdraws only frozen cards from the live card reply target', async () => {
    const map = new Map<string, FrozenCard>();
    map.set('topic_a', makeFrozen('om_card_a', { replyTargetKey: 'thread:om_topic_a' }));
    map.set('topic_b', makeFrozen('om_card_b', { replyTargetKey: 'thread:om_topic_b' }));
    map.set('legacy', makeFrozen('om_card_legacy'));
    const ds = makeDs(map);
    ds.streamCardId = 'om_card_b_live';
    ds.streamCardReplyTargetKey = 'thread:om_topic_b';

    await recallFrozenCards(ds);

    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_card_b');
    expect(ds.frozenCards?.has('topic_a')).toBe(true);
    expect(ds.frozenCards?.has('topic_b')).toBe(false);
    // Old persisted cards have no trustworthy topic attribution. Once the live
    // card does, fail safe instead of potentially withdrawing another topic.
    expect(ds.frozenCards?.has('legacy')).toBe(true);
  });
});

describe('restoreUsageLimitRuntimeState', () => {
  it.each([
    { label: 'default folded', configured: undefined, expected: true },
    { label: 'explicit folded', configured: true, expected: true },
    { label: 'classic', configured: false, expected: false },
  ])('marks restored limit sessions limited and re-arms the retry timer ($label layout)', ({ configured, expected }) => {
    vi.useFakeTimers();
    getBotMock.mockReturnValue({
      config: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        ...(configured === undefined ? {} : { streamingCardFoldedLayout: configured }),
      },
    });
    const now = Date.now();
    const ds = makeDs();
    ds.streamCardId = 'om_live_limit';
    ds.streamCardNonce = 'nonce_limit';
    ds.session.webPort = 8080;
    ds.workerPort = null;
    ds.usageLimit = {
      limited: true,
      kind: 'usage',
      retryAtMs: now + 1_000,
      retryLabel: '10:01 AM',
      retryReady: false,
    };

    restoreUsageLimitRuntimeState(ds);

    expect(ds.lastScreenStatus).toBe('limited');
    expect(ds.usageLimitRetryTimer).toBeDefined();
    expect(ds.usageLimit.retryReady).toBe(false);
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);

    expect(ds.usageLimit.retryReady).toBe(true);
    expect(persistStreamCardStateMock).toHaveBeenCalledWith(ds);
    expect(buildStreamingCard).toHaveBeenCalledWith(
      // 首参为 { sessionId, historyUrl } 包装；本夹具开关关，historyUrl 为 undefined。
      expect.objectContaining({ sessionId: SESSION_ID }),
      'om_root',
      '',
      't',
      '',
      'limited',
      'claude-code',
      'hidden',
      'nonce_limit',
      undefined,
      false,
      false,
      'zh',
      ds.usageLimit,
      undefined,
      false,
      // 17th arg: streaming-card usage snapshot (no transcript in this test →
      // empty; turnTokens is always present, null when no turn delta is known).
      // A supported Claude session also carries the idle auto-compact toggle state.
      // Group sessions also carry this bot's context sharing status (never enabled here).
      { context: null, tokens: null, turnTokens: null, idleAutoCompact: { enabled: false, minutes: 55 }, contextSharing: 'off' },
      // 18th arg: no configured runtime display name for this Claude fixture.
      undefined,
      // 19th arg: Codex Fast tier badge — undefined for this non-Codex fixture.
      undefined,
      // 20th arg: idle-card label ('silent' / 'completed') — neither here.
      undefined,
      // 21st arg: per-bot dshRuntime — undefined for this Claude fixture (only
      // meaningful for cliId 'dsh', where 'tui' keeps the 🗜️ compact button).
      undefined,
      // 22nd arg: no streaming-card buttons are hidden by default.
      [],
      // 23rd arg: screenshot-unavailable placeholder flag — not set on restore.
      false,
      // 24th arg: per-chat substitute card control — unavailable for this fixture.
      undefined,
      false,
      // 26th arg: captured Codex App native-stop target — absent for this Claude fixture.
      undefined,
      // 27th arg: retry-ready redraw preserves the per-bot layout preference,
      // including the legacy/default configuration where the key is absent.
      expected,
      // 28th arg: safe daemon-owned startup diagnosis — absent on this restore redraw.
      undefined,
      // 29th arg: shared More-Actions panel pin state — no pin persisted in this fixture.
      false,
      // 30th arg: live bot config threaded for the reply-footer effort-source
      // display preference (replyFooterEffortSource defaults to on; the config
      // object is the same mock bot config installed above).
      {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        ...(configured === undefined ? {} : { streamingCardFoldedLayout: configured }),
      },
    );
    expect(updateMessageMock).toHaveBeenCalledWith(APP_ID, 'om_live_limit', '{}');
  });

  it('marks already-expired restored limits retry-ready immediately', () => {
    vi.useFakeTimers();
    const now = Date.now();
    const ds = makeDs();
    ds.usageLimit = {
      limited: true,
      kind: 'usage',
      retryAtMs: now - 1_000,
      retryLabel: '9:59 AM',
      retryReady: false,
    };

    restoreUsageLimitRuntimeState(ds);

    expect(ds.lastScreenStatus).toBe('limited');
    expect(ds.usageLimit.retryReady).toBe(true);
    expect(ds.usageLimitRetryTimer).toBeUndefined();
    expect(persistStreamCardStateMock).toHaveBeenCalledWith(ds);
  });

  it('Plan B: a meeting-agent session patches its Lark card on retry-ready like a normal session', () => {
    vi.useFakeTimers();
    const now = Date.now();
    const ds = makeDs();
    // The vcMeetingReceiver marker is now pure delivery metadata — it no longer
    // suppresses the streaming card, so a meeting agent's usage-limit card patch
    // proceeds exactly like any ordinary chat-scope session.
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    ds.streamCardId = 'om_legacy_card';
    ds.session.webPort = 8080;
    ds.usageLimit = {
      limited: true,
      kind: 'usage',
      retryAtMs: now + 1_000,
      retryLabel: '10:01 AM',
      retryReady: false,
    };

    restoreUsageLimitRuntimeState(ds);
    vi.advanceTimersByTime(1_000);

    expect(ds.usageLimit.retryReady).toBe(true);
    expect(persistStreamCardStateMock).toHaveBeenCalledWith(ds);
    // Card patch now proceeds (no VC suppression): the retry-ready state reaches
    // the live card the same way it does for a normal session.
    expect(updateMessageMock).toHaveBeenCalled();
  });
});

describe('meeting-agent streaming card (Plan B)', () => {
  it('posts a fresh group-visible streaming card for a meeting-agent session', async () => {
    const ds = makeDs();
    // Under Plan B the meeting agent is an ordinary chat-scope session, so its
    // streaming card surfaces like any group session (the "看不到流式卡片" fix).
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app', meetingId: 'meeting-1',
      memberId: 'member-1', memberEpoch: 1,
    };
    ds.workerPort = 4567;
    ds.workerReady = true;
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_card');

    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(true);
    expect(sessionReply).toHaveBeenCalled();
    expect(buildStreamingCard).toHaveBeenCalled();
  });
});

describe('postFreshStreamingCard', () => {
  it('uses the runtime lane slot while posting /card to the visible root', async () => {
    const ds = makeDs();
    ds.runtimeRoutingAnchor = 'lane:source:fresh-b';
    ds.workerReady = true;
    const registry = new Map([[activeSessionKey(ds), ds]]);
    expect(registry.has(sessionKey('om_root', APP_ID))).toBe(false);
    setActiveSessionsRegistry(registry);
    const sessionReply = vi.fn(async () => 'om_lane_fresh_card');

    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(true);

    expect(sessionReply.mock.calls[0]?.[0]).toBe('om_root');
    expect(sessionReply.mock.calls[0]?.[3]).toBe(APP_ID);
    expect(ds.streamCardId).toBe('om_lane_fresh_card');
    expect(deleteMessageMock).not.toHaveBeenCalledWith(APP_ID, 'om_lane_fresh_card');
  });

  it('completes /card publication before its deferred Pin chain settles', async () => {
    let resolvePin!: (value: { messageId: string; operatorId: string; operatorIdType: string }) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolvePin = resolve;
    }));
    getBotMock.mockReturnValue({
      config: { larkAppId: APP_ID, cliId: 'claude-code', pinStreamingCard: true },
    } as any);
    const ds = makeDs(new Map());
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardReplyTargetKey = 'thread:om_root';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_fresh_card');
    let settled = false;
    let result: boolean | undefined;
    const pending = postFreshStreamingCard(ds, sessionReply).then(value => {
      settled = true;
      result = value;
      return value;
    });

    await vi.waitFor(() => expect(pinMessageMock).toHaveBeenCalledWith(APP_ID, 'om_fresh_card'));

    expect(typeof resolvePin).toBe('function');
    expect(settled).toBe(true);
    expect(result).toBe(true);
    expect(ds.streamCardId).toBe('om_fresh_card');
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_previous');

    resolvePin({ messageId: 'om_fresh_card', operatorId: APP_ID, operatorIdType: 'app_id' });
    await expect(pending).resolves.toBe(true);
  });

  it('discards /card POST results once remote retirement starts waiting', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    activate(ds);

    const pending = postFreshStreamingCard(ds, sessionReply);
    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-fresh-card' };
    resolvePost('om_stale_fresh_card');

    await expect(pending).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBe('om_previous');
    expect(ds.streamCardNonce).toBe('nonce_previous');
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_stale_fresh_card');
    expect(pinMessageMock).not.toHaveBeenCalledWith(APP_ID, 'om_stale_fresh_card');
  });

  it('fails closed for apiOnly sessions and never attempts /card Pinning', async () => {
    getBotMock.mockReturnValue({
      config: { larkAppId: APP_ID, cliId: 'claude-code', apiOnly: true, pinStreamingCard: true },
    } as any);
    const ds = makeDs();
    ds.workerReady = true;
    const sessionReply = vi.fn(async () => 'om_api_only_card');

    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(false);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(pinMessageMock).not.toHaveBeenCalled();
    expect(unpinMessageMock).not.toHaveBeenCalled();
  });
});

describe('postTurnStartingCard', () => {
  it('does not start a card POST while Riff retirement is already active', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-before-post' };
    const sessionReply = vi.fn(async () => 'om_forbidden');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(false);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.streamCardPending).toBe(true);
    expect(ds.streamCardPendingTurnId).toBe('om_turn_1');
  });

  it('starts a live Grok turn as working instead of starting', async () => {
    getBotMock.mockReturnValue({
      config: { larkAppId: APP_ID, cliId: 'grok' },
    } as any);
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_grok_card');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(true);

    expect(buildStreamingCardMock.mock.calls[0]?.[5]).toBe('working');
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('reconciles the posted card when worker status changes during the POST', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.lastScreenStatus = 'idle';
    ds.lastScreenContent = '';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    expect(pendingStartingCardPublication(ds)).toBeDefined();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(buildStreamingCardMock.mock.calls[0]?.[5]).toBe('starting');

    ds.lastScreenStatus = 'working';
    ds.lastScreenContent = 'Grok is thinking';
    ds.streamCardStatusRevision = (ds.streamCardStatusRevision ?? 0) + 1;

    resolvePost('om_turn_card_1');
    await expect(post).resolves.toBe(true);
    await flush();

    const statuses = buildStreamingCardMock.mock.calls.map(call => call[5]);
    expect(statuses).toContain('working');
    expect(buildStreamingCardMock.mock.calls.at(-1)?.[4]).toBe('Grok is thinking');
    expect(updateMessageMock).toHaveBeenCalledWith(APP_ID, 'om_turn_card_1', '{}');
  });

  it('does not patch when no newer worker status arrived during the POST', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_turn_card_stable');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(true);

    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('posts a new-turn card immediately without waiting for screen_update', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.currentTurnTitle = 'first turn';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_turn_card_1');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(true);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0][4]).toBe('om_turn_1');
    expect(ds.streamCardId).toBe('om_turn_card_1');
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
  });

  it('does not post the unified placeholder while another turn still owns the terminal', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    getBotMock.mockReturnValue({
      config: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        disableStreamingCard: true,
        replyCardMode: 'unified',
        apiOnly: false,
      },
    } as any);
    const ds = makeDs();
    ds.workerGeneration = 3;
    ds.captureIdentity = { workerGeneration: 3, revision: 1, turnId: 'om_active' };
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_followup';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_should_not_post');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_followup')).resolves.toBe(false);

    expect(unifiedReplyTurnNotCapturing(ds, 'om_followup')).toBe(true);
    expect(replyCardModeFor(ds, 'om_followup')).toBe('unified');
    expect(sessionReply).not.toHaveBeenCalled();
    expect(updateTurnReplyCardMock).not.toHaveBeenCalled();
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);
    expect(updateTurnReplyCardMock).not.toHaveBeenCalled();

    let settlePlaceholder!: (result: { messageId: string }) => void;
    updateTurnReplyCardMock.mockImplementationOnce(() => new Promise(resolve => { settlePlaceholder = resolve; }));
    ds.captureIdentity = { workerGeneration: 3, revision: 2, turnId: 'om_followup' };
    expect(unifiedReplyTurnNotCapturing(ds, 'om_followup')).toBe(false);
    const release = releaseDeferredUnifiedReplyCard(ds, sessionReply);
    expect(pendingStartingCardPublication(ds)).toBeDefined();
    settlePlaceholder({ messageId: 'om_placeholder' });
    await expect(release).resolves.toBe(true);
    await flush();
    expect(pendingStartingCardPublication(ds)).toBeUndefined();
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
    expect(updateTurnReplyCardMock.mock.calls[0]?.[1]).toBe('om_followup');
    expect(updateTurnReplyCardMock.mock.calls[0]?.[2]).toEqual({ kind: 'start' });
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
  });

  it('holds the queue-commit start until capture identity releases a working card', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    getBotMock.mockReturnValue({
      config: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        disableStreamingCard: true,
        replyCardMode: 'unified',
        apiOnly: false,
      },
    } as any);
    const ds = makeDs();
    const worker = new EventEmitter() as any;
    worker.killed = false;
    worker.connected = true;
    worker.pid = 123;
    worker.send = vi.fn();
    worker.kill = vi.fn();
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    ds.worker = worker;
    ds.workerGeneration = 3;
    ds.session.workerGeneration = 3;
    ds.captureIdentity = { workerGeneration: 3, revision: 1, turnId: 'om_active' };
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_followup';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_placeholder');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() } as any);

    await expect(postTurnStartingCard(ds, sessionReply, 'om_followup')).resolves.toBe(false);
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 3);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_followup' });
    await flush();

    expect(ds.captureIdentity?.turnId).toBe('om_active');
    expect(updateTurnReplyCardMock).not.toHaveBeenCalled();

    worker.emit('message', { type: 'capture_identity', revision: 2, turnId: 'om_followup' });
    await vi.waitFor(() => expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1));
    expect(updateTurnReplyCardMock.mock.calls[0]?.[1]).toBe('om_followup');
    expect(updateTurnReplyCardMock.mock.calls[0]?.[2]).toEqual({ kind: 'start' });
    worker.removeAllListeners();
    ds.worker = null;
  });

  it('posts the unified placeholder immediately when this turn is already capturing', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    getBotMock.mockReturnValue({
      config: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        disableStreamingCard: true,
        replyCardMode: 'unified',
        apiOnly: false,
      },
    } as any);
    const ds = makeDs();
    ds.workerGeneration = 3;
    ds.captureIdentity = { workerGeneration: 3, revision: 4, turnId: 'om_followup' };
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_followup';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_placeholder');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_followup')).resolves.toBe(true);

    expect(replyCardModeFor(ds, 'om_followup')).toBe('unified');
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
    expect(updateTurnReplyCardMock.mock.calls[0]?.[1]).toBe('om_followup');
    expect(updateTurnReplyCardMock.mock.calls[0]?.[2]).toEqual({ kind: 'refresh' });
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
  });

  it('posts the unified placeholder immediately when no capture identity exists yet', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    getBotMock.mockReturnValue({
      config: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        disableStreamingCard: true,
        replyCardMode: 'unified',
        apiOnly: false,
      },
    } as any);
    const ds = makeDs();
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_first';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_placeholder');

    await postTurnStartingCard(ds, sessionReply, 'om_first');

    expect(unifiedReplyTurnNotCapturing(ds, 'om_first')).toBe(false);
    expect(replyCardModeFor(ds, 'om_first')).toBe('unified');
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
    expect(updateTurnReplyCardMock.mock.calls[0]?.[1]).toBe('om_first');
    expect(updateTurnReplyCardMock.mock.calls[0]?.[2]).toEqual({ kind: 'refresh' });
  });

  it.each(['doubao', 'claude-code'])('holds the cold %s native thinking placeholder until its exact capture identity arrives', async cliId => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    getBotMock.mockReturnValue({ config: {
      larkAppId: APP_ID, cliId, disableStreamingCard: true,
      replyCardMode: 'unified', replyCardNativeCot: true, apiOnly: false,
    } } as any);
    const ds = makeDs();
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_first';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_placeholder');

    await postTurnStartingCard(ds, sessionReply, 'om_first');
    expect(updateTurnReplyCardMock).not.toHaveBeenCalled();
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);

    ds.workerGeneration = 1;
    ds.captureIdentity = { workerGeneration: 1, revision: 1,
      turnId: 'om_other', dispatchAttempt: 1 };
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);
    expect(updateTurnReplyCardMock).not.toHaveBeenCalled();

    ds.captureIdentity = { ...ds.captureIdentity, revision: 2, turnId: 'om_first' };
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(true);
    expect(updateTurnReplyCardMock).toHaveBeenCalledTimes(1);
    expect(updateTurnReplyCardMock.mock.calls[0]?.[1]).toBe('om_first');
    await expect(releaseDeferredUnifiedReplyCard(ds, sessionReply)).resolves.toBe(false);
  });

  it('isolates frozen-card cleanup when one chat session moves A to B to A', async () => {
    const ds = makeDs();
    ds.scope = 'chat';
    ds.workerReady = true;
    ds.streamCardId = 'om_card_a1';
    ds.streamCardNonce = 'nonce_a1';
    ds.streamCardReplyTargetKey = 'thread:om_topic_a';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_b1';
    ds.currentTurnTitle = 'topic B';
    activate(ds);
    ds.session.turnReplyContexts = {
      om_turn_b1: { target: { mode: 'thread', rootMessageId: 'om_topic_b' } },
      om_turn_a2: { target: { mode: 'thread', rootMessageId: 'om_topic_a' } },
    };
    const sessionReply = vi.fn()
      .mockResolvedValueOnce('om_card_b1')
      .mockResolvedValueOnce('om_card_a2');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_b1')).resolves.toBe(true);

    expect(ds.streamCardReplyTargetKey).toBe('thread:om_topic_b');
    expect(deleteMessageMock).not.toHaveBeenCalled();
    expect([...ds.frozenCards!.values()].map(card => card.messageId)).toEqual(['om_card_a1']);

    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 2;
    ds.streamCardPendingTurnId = 'om_turn_a2';
    ds.currentTurnTitle = 'topic A again';

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_a2')).resolves.toBe(true);

    expect(ds.streamCardReplyTargetKey).toBe('thread:om_topic_a');
    expect(deleteMessageMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_card_a1');
    expect([...ds.frozenCards!.values()].map(card => card.messageId)).toEqual(['om_card_b1']);
    expect([...ds.frozenCards!.values()][0]?.replyTargetKey).toBe('thread:om_topic_b');
  });

  it('posts the newest queued turn after an older card POST finishes', async () => {
    let resolveFirst!: (messageId: string) => void;
    const sessionReply = vi.fn()
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce('om_turn_card_2');
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.currentTurnTitle = 'first turn';
    activate(ds);

    const firstPost = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    expect(sessionReply).toHaveBeenCalledTimes(1);

    ds.streamCardTurnGeneration = 2;
    ds.streamCardPendingTurnId = 'om_turn_2';
    ds.currentTurnTitle = 'second turn';
    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_2')).resolves.toBe(false);

    resolveFirst('om_turn_card_1');
    await firstPost;
    await flush();
    await flush();

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[1][4]).toBe('om_turn_2');
    expect(ds.streamCardId).toBe('om_turn_card_2');
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_turn_card_1');
  });

  it('restores the previous live card when the starting-card POST fails', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.currentTurnTitle = 'first turn';
    activate(ds);
    const sessionReply = vi.fn(async () => { throw new Error('network unavailable'); });

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(false);

    expect(ds.streamCardId).toBe('om_previous');
    expect(ds.streamCardNonce).toBe('nonce_previous');
    expect(ds.streamCardPending).toBe(true);
    expect(ds.streamCardPendingTurnId).toBe('om_turn_1');
    expect(deleteMessageMock).not.toHaveBeenCalled();
  });

  it('does not let an old POST overwrite a replacement session', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.session = {
      ...ds.session,
      sessionId: 'sess-replacement',
      rootMessageId: 'om_replacement_root',
    };
    ds.streamCardId = undefined;
    ds.streamCardNonce = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    persistStreamCardStateMock.mockClear();

    resolvePost('om_stale_turn_card');
    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(ds.streamCardNonce).toBeUndefined();
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_stale_turn_card');
  });

  it('deletes an orphan card when the session closes during POST', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.session.status = 'closed' as any;
    ds.streamCardId = undefined;
    ds.streamCardNonce = undefined;
    persistStreamCardStateMock.mockClear();

    resolvePost('om_orphan_card');
    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(ds.streamCardNonce).toBeUndefined();
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_orphan_card');
  });

  it('does not adopt an old-route card after a completed transfer', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.session.rootMessageId = 'om_transferred_root';
    ds.streamCardId = undefined;
    ds.streamCardNonce = undefined;

    resolvePost('om_old_route_card');
    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(ds.streamCardNonce).toBeUndefined();
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_old_route_card');
  });

  it('does not roll an old POST failure back into a replacement session', async () => {
    let rejectPost!: (error: Error) => void;
    const sessionReply = vi.fn(() => new Promise<string>((_resolve, reject) => { rejectPost = reject; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.session = {
      ...ds.session,
      sessionId: 'sess-replacement',
      rootMessageId: 'om_replacement_root',
    };
    ds.streamCardId = undefined;
    ds.streamCardNonce = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    persistStreamCardStateMock.mockClear();

    rejectPost(new Error('old route failed'));
    await expect(post).resolves.toBe(false);

    expect(ds.streamCardId).toBeUndefined();
    expect(ds.streamCardNonce).toBeUndefined();
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();
  });

  it('discards an in-flight card when Riff explicit close starts preparing', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-1' };
    resolvePost('om_riff_orphan_card');

    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBe('om_previous');
    expect(ds.streamCardNonce).toBe('nonce_previous');
    expect(ds.streamCardPending).toBe(true);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_riff_orphan_card');
  });

  it('discards an in-flight card when Riff daemon shutdown starts preparing', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.remoteShutdownState = { phase: 'preparing', requestId: 'shutdown-1' };
    resolvePost('om_riff_shutdown_orphan_card');

    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).toBe('om_previous');
    expect(ds.streamCardNonce).toBe('nonce_previous');
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_riff_shutdown_orphan_card');
  });

  it('can retry after Riff close preparation aborts without leaving the sentinel stuck', async () => {
    let resolveFirst!: (messageId: string) => void;
    const sessionReply = vi.fn()
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce('om_retry_card');
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardId = 'om_previous';
    ds.streamCardNonce = 'nonce_previous';
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);

    const firstPost = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    ds.remoteCloseState = { phase: 'preparing', requestId: 'close-abort' };
    resolveFirst('om_aborted_close_orphan_card');
    await expect(firstPost).resolves.toBe(false);

    ds.remoteCloseState = undefined;
    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_1')).resolves.toBe(true);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(ds.streamCardId).toBe('om_retry_card');
    expect(ds.streamCardPending).toBe(false);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_aborted_close_orphan_card');
  });

  it('rejects a POST whose active registry key was taken by another session', async () => {
    let resolvePost!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { resolvePost = resolve; }));
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    const registryKey = activeSessionKey(ds);
    const registry = new Map([[registryKey, ds]]);
    setActiveSessionsRegistry(registry);

    const post = postTurnStartingCard(ds, sessionReply, 'om_turn_1');
    registry.set(registryKey, makeDs());
    resolvePost('om_displaced_registry_card');

    await expect(post).resolves.toBe(false);
    await flush();

    expect(ds.streamCardId).not.toBe('om_displaced_registry_card');
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_displaced_registry_card');
  });

  it('starts the successor turn before the older turn Pin chain settles', async () => {
    let resolvePin!: (value: { messageId: string; operatorId: string; operatorIdType: string }) => void;
    pinMessageMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve; }));
    getBotMock.mockReturnValue({
      config: { larkAppId: APP_ID, cliId: 'claude-code', pinStreamingCard: true },
    } as any);
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_old';
    activate(ds);
    const sessionReply = vi.fn()
      .mockResolvedValueOnce('om_turn_card_old')
      .mockResolvedValueOnce('om_turn_card_successor');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_old')).resolves.toBe(true);
    expect(sessionReply).toHaveBeenCalledTimes(1);

    ds.streamCardTurnGeneration = 2;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_successor';
    ds.streamCardId = undefined;
    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_successor')).resolves.toBe(true);

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(ds.streamCardId).toBe('om_turn_card_successor');

    resolvePin({ messageId: 'om_turn_card_old', operatorId: APP_ID, operatorIdType: 'app_id' });
    await flush();
    await flush();
  });
});

// ─── P3 helper: parkStreamCard ─────────────────────────────────────────────

describe('parkStreamCard', () => {
  it('moves the live streamCard into frozenCards and persists', () => {
    const ds = makeDs();
    ds.streamCardId = 'om_live';
    ds.streamCardNonce = 'nonce_live';
    ds.lastScreenContent = 'snapshot text';
    ds.currentTurnTitle = 'Some turn';
    ds.displayMode = 'screenshot';
    ds.currentImageKey = 'img_key_xyz';
    ds.session.cliId = 'codex';
    ds.codexServiceTier = {
      model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
    };
    ds.silentIdleTurnId = 'om_live_turn';

    parkStreamCard(ds);

    expect(ds.frozenCards?.size).toBe(1);
    const entry = ds.frozenCards?.get('nonce_live');
    expect(entry?.messageId).toBe('om_live');
    expect(entry?.content).toBe('snapshot text');
    expect(entry?.title).toBe('Some turn');
    expect(entry?.displayMode).toBe('screenshot');
    expect(entry?.imageKey).toBe('img_key_xyz');
    expect(entry?.codexServiceTierBadge).toBe('⚡ priority');
    // 新字段 idleLabel 为准；'silent' 同时写旧字段 silentIdle 供旧版 daemon 读盘。
    expect(entry?.idleLabel).toBe('silent');
    expect(entry?.silentIdle).toBe(true);
    expect(ds.parkedStreamCardNonce).toBe('nonce_live');
    expect(saveFrozenCardsMock).toHaveBeenCalledTimes(1);
    expect(saveFrozenCardsMock).toHaveBeenCalledWith(SESSION_ID, ds.frozenCards);
  });

  it("freezes a transcript-delivered turn with idleLabel 'completed' (no legacy silentIdle)", () => {
    const ds = makeDs();
    ds.streamCardId = 'om_live';
    ds.streamCardNonce = 'nonce_live';
    ds.lastScreenContent = 'snapshot text';
    ds.completedIdleTurnId = 'om_live_turn';

    parkStreamCard(ds);

    const entry = ds.frozenCards?.get('nonce_live');
    expect(entry?.idleLabel).toBe('completed');
    expect(entry?.silentIdle).toBeUndefined();
  });

  it('freezes a plain idle turn with neither idleLabel nor silentIdle', () => {
    const ds = makeDs();
    ds.streamCardId = 'om_live';
    ds.streamCardNonce = 'nonce_live';

    parkStreamCard(ds);

    const entry = ds.frozenCards?.get('nonce_live');
    expect(entry?.idleLabel).toBeUndefined();
    expect(entry?.silentIdle).toBeUndefined();
  });

  it('does not leak a stale Codex tier snapshot into a non-Codex frozen card', () => {
    const ds = makeDs();
    ds.streamCardId = 'om_live';
    ds.streamCardNonce = 'nonce_live';
    ds.session.cliId = 'claude-code';
    ds.codexServiceTier = {
      model: 'gpt-5.6-sol', serviceTier: 'priority', nonDefault: true,
    };

    parkStreamCard(ds);

    expect(ds.frozenCards?.get('nonce_live')?.codexServiceTierBadge).toBeUndefined();
  });

  it('is a no-op when streamCardId is missing', () => {
    const ds = makeDs();
    parkStreamCard(ds);
    expect(ds.frozenCards).toBeUndefined();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
  });

  it('is a no-op when streamCardId is the in-flight POST sentinel', () => {
    const ds = makeDs();
    ds.streamCardId = '__posting__';
    ds.streamCardNonce = 'nonce_x';
    parkStreamCard(ds);
    expect(ds.frozenCards).toBeUndefined();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
  });

  it('is a no-op when streamCardNonce is missing', () => {
    // Without a nonce there is no key to associate the entry with — skip
    // rather than synthesize one (callers must own the nonce lifecycle).
    const ds = makeDs();
    ds.streamCardId = 'om_live';
    parkStreamCard(ds);
    expect(ds.frozenCards).toBeUndefined();
    expect(saveFrozenCardsMock).not.toHaveBeenCalled();
  });

  it('preserves existing frozen entries when parking a new one', () => {
    const map = new Map<string, FrozenCard>();
    map.set('older', makeFrozen('om_older'));
    const ds = makeDs(map);
    ds.streamCardId = 'om_now';
    ds.streamCardNonce = 'nonce_now';

    parkStreamCard(ds);

    expect(ds.frozenCards?.size).toBe(2);
    expect(ds.frozenCards?.get('older')?.messageId).toBe('om_older');
    expect(ds.frozenCards?.get('nonce_now')?.messageId).toBe('om_now');
  });

  it('lazy-loads existing entries from disk before parking', () => {
    // Models the daemon-restart path: ds.frozenCards is undefined because
    // restoreActiveSessions doesn't pre-load it, but the on-disk JSON
    // already holds frozen messageIds from earlier turns. Parking must
    // merge with disk state instead of overwriting it — otherwise those
    // earlier cards would be stranded in the thread.
    const onDisk = new Map<string, FrozenCard>();
    onDisk.set('persisted_a', makeFrozen('om_disk_a'));
    onDisk.set('persisted_b', makeFrozen('om_disk_b'));
    loadFrozenCardsMock.mockReturnValue(onDisk);

    const ds = makeDs(undefined);
    ds.streamCardId = 'om_live';
    ds.streamCardNonce = 'nonce_live';

    parkStreamCard(ds);

    expect(loadFrozenCardsMock).toHaveBeenCalledWith(SESSION_ID);
    expect(ds.frozenCards?.size).toBe(3);
    expect(ds.frozenCards?.get('persisted_a')?.messageId).toBe('om_disk_a');
    expect(ds.frozenCards?.get('persisted_b')?.messageId).toBe('om_disk_b');
    expect(ds.frozenCards?.get('nonce_live')?.messageId).toBe('om_live');
    // saveFrozenCards must persist the merged Map, not just the new entry.
    expect(saveFrozenCardsMock).toHaveBeenCalledTimes(1);
    const persistedMap = saveFrozenCardsMock.mock.calls[0][1] as Map<string, FrozenCard>;
    expect(persistedMap.size).toBe(3);
  });
});

// ─── P1 regression: stale withdrawn PATCH must not clobber active card ─────

describe('scheduleCardPatch withdrawn handling', () => {
  it('does NOT clear ds.streamCardId when the withdrawn cardId is no longer active', async () => {
    // Models the race introduced by auto-recall: a freeze PATCH for the
    // previous turn's card is still in flight when the new card POSTs and
    // recall deletes the old message. The PATCH then surfaces a
    // MessageWithdrawnError — but ds.streamCardId already points at the
    // new live card, so the catch must NOT clear it.
    const ds = makeDs();
    activate(ds);
    ds.streamCardId = 'om_OLD';
    ds.streamCardNonce = 'nonce_old';

    let rejectPatch!: (err: Error) => void;
    updateMessageMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectPatch = reject; }),
    );

    scheduleCardPatch(ds, '{"freeze":true}');
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_OLD');

    // Simulate auto-recall: new card now live, ds.streamCardId advanced.
    ds.streamCardId = 'om_NEW';

    rejectPatch(new MessageWithdrawnError('om_OLD'));
    await flush();

    expect(ds.streamCardId).toBe('om_NEW');
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();
  });

  it('DOES clear ds.streamCardId when the withdrawn card is still the active one', async () => {
    // Original behavior preserved: an unrelated user-side withdraw of the
    // current card must still null out the reference so a fresh card is
    // POSTed on the next screen_update.
    const ds = makeDs();
    activate(ds);
    ds.streamCardId = 'om_ACTIVE';
    ds.streamCardNonce = 'nonce';

    let rejectPatch!: (err: Error) => void;
    updateMessageMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectPatch = reject; }),
    );

    scheduleCardPatch(ds, '{"any":true}');
    rejectPatch(new MessageWithdrawnError('om_ACTIVE'));
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(persistStreamCardStateMock).toHaveBeenCalledTimes(1);
  });
});

// ─── Lark 230031: card past its 14-day edit window must not be retried ──────

describe('scheduleCardPatch expired (230031) handling', () => {
  it('clears and persists the active expired card and never PATCHes it again', async () => {
    // Lark rejects every PATCH with 230031 once a card is older than 14 days.
    // The message still exists (unlike 230011), but the failure is permanent:
    // the periodic usage tick must drop the dead id (persisted across restart)
    // instead of replaying the same PATCH every interval.
    const ds = makeDs();
    activate(ds);
    ds.streamCardId = 'om_OLD14';
    ds.streamCardNonce = 'nonce';

    let rejectPatch!: (err: Error) => void;
    updateMessageMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectPatch = reject; }),
    );

    scheduleCardPatch(ds, '{"v":1}');
    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(updateMessageMock.mock.calls[0][1]).toBe('om_OLD14');

    rejectPatch(new MessageUpdateExpiredError('om_OLD14'));
    await flush();

    expect(ds.streamCardId).toBeUndefined();
    expect(persistStreamCardStateMock).toHaveBeenCalledTimes(1);

    // The next usage tick / re-render no longer PATCHes the dead card; the next
    // real screen_update POSTs a fresh card through the normal new-card path.
    updateMessageMock.mockClear();
    scheduleCardPatch(ds, '{"v":2}');
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('does NOT clear the active card when an in-flight PATCH to an older card expires', async () => {
    // Same race as the auto-recall case: while a freeze PATCH to the previous
    // card is in flight, a new card becomes active. The old PATCH expiring must
    // not forget the live new card.
    const ds = makeDs();
    activate(ds);
    ds.streamCardId = 'om_OLD';
    ds.streamCardNonce = 'nonce_old';

    let rejectPatch!: (err: Error) => void;
    updateMessageMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectPatch = reject; }),
    );

    scheduleCardPatch(ds, '{"freeze":true}');
    ds.streamCardId = 'om_NEW';

    rejectPatch(new MessageUpdateExpiredError('om_OLD'));
    await flush();

    expect(ds.streamCardId).toBe('om_NEW');
    expect(persistStreamCardStateMock).not.toHaveBeenCalled();
  });
});

describe('scheduleCardPatch adjacent duplicate handling', () => {
  it('warns once per minute for user-triggered PATCH failures with sanitized Lark fields', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T00:00:00Z'));
    const ds = makeDs();
    ds.streamCardId = 'om_USER';
    const failure = Object.assign(new Error('request failed'), {
      response: {
        status: 400,
        data: { code: 230001, msg: 'card cannot be updated', log_id: 'log_safe' },
      },
      config: { headers: { Authorization: 'Bearer secret' } },
    });
    updateMessageMock.mockRejectedValue(failure);

    scheduleCardPatch(ds, '{"state":1}', undefined, { userInitiated: true });
    await vi.runAllTimersAsync();
    scheduleCardPatch(ds, '{"state":2}', undefined, { userInitiated: true });
    await vi.runAllTimersAsync();

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    const warning = String(loggerWarnMock.mock.calls[0]?.[0]);
    expect(warning).toContain('HTTP 400 code=230001 card cannot be updated log_id=log_safe');
    expect(warning).not.toContain('Bearer secret');
    expect(loggerDebugMock).toHaveBeenCalledTimes(1);
  });

  it('drops an identical PATCH queued for the same card after the in-flight PATCH succeeds', async () => {
    const ds = makeDs();
    ds.streamCardId = 'om_SAME';

    let resolvePatch!: () => void;
    updateMessageMock.mockImplementationOnce(
      () => new Promise<void>(resolve => { resolvePatch = resolve; }),
    );

    scheduleCardPatch(ds, '{"state":"same"}');
    scheduleCardPatch(ds, '{"state":"same"}');

    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(ds.pendingCardId).toBe('om_SAME');
    expect(ds.pendingCardJson).toBe('{"state":"same"}');

    resolvePatch();
    await flush();

    expect(updateMessageMock).toHaveBeenCalledTimes(1);
    expect(ds.pendingCardId).toBeUndefined();
    expect(ds.pendingCardJson).toBeUndefined();
    expect(ds.cardPatchInFlight).toBe(false);

    // The optimization is adjacency-only: once the successful PATCH has
    // settled, the same state scheduled later must still reach Lark.
    scheduleCardPatch(ds, '{"state":"same"}');
    expect(updateMessageMock).toHaveBeenCalledTimes(2);
    await flush();
    expect(ds.cardPatchInFlight).toBe(false);
  });

  it('retries an identical queued PATCH when the in-flight PATCH fails', async () => {
    const ds = makeDs();
    ds.streamCardId = 'om_RETRY';

    let rejectPatch!: (error: Error) => void;
    let resolveRetry!: () => void;
    updateMessageMock
      .mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => { rejectPatch = reject; }),
      )
      .mockImplementationOnce(
        () => new Promise<void>(resolve => { resolveRetry = resolve; }),
      );

    scheduleCardPatch(ds, '{"state":"retry"}');
    scheduleCardPatch(ds, '{"state":"retry"}');

    rejectPatch(new Error('temporary failure'));
    await flush();

    expect(updateMessageMock).toHaveBeenCalledTimes(2);
    expect(updateMessageMock.mock.calls[1]).toEqual([
      APP_ID,
      'om_RETRY',
      '{"state":"retry"}',
    ]);

    resolveRetry();
    await flush();
    expect(ds.cardPatchInFlight).toBe(false);
  });

  it('does not deduplicate identical JSON queued for a different card', async () => {
    const ds = makeDs();
    ds.streamCardId = 'om_OLD';

    let resolveOldPatch!: () => void;
    let resolveNewPatch!: () => void;
    updateMessageMock
      .mockImplementationOnce(
        () => new Promise<void>(resolve => { resolveOldPatch = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise<void>(resolve => { resolveNewPatch = resolve; }),
      );

    scheduleCardPatch(ds, '{"state":"same-json"}');
    ds.streamCardId = 'om_NEW';
    scheduleCardPatch(ds, '{"state":"same-json"}');

    resolveOldPatch();
    await flush();

    expect(updateMessageMock).toHaveBeenCalledTimes(2);
    expect(updateMessageMock.mock.calls[1]).toEqual([
      APP_ID,
      'om_NEW',
      '{"state":"same-json"}',
    ]);

    resolveNewPatch();
    await flush();
    expect(ds.cardPatchInFlight).toBe(false);
  });
});

// ─── Periodic usage refresh timer (PR #637 follow-up, codex review) ──────────
//
// The streaming card re-renders every USAGE_REFRESH_INTERVAL_MS while a turn is
// working so the total/turn usage climbs live. codex flagged five reachability
// gaps in the first cut; these lock the corrected contract:
//   - the arm predicate must NOT depend on the Web Terminal port (ZMX ready with
//     port=0 must still refresh), and must gate on native-usage CLI capability
//     (opencode/kimi/… have no transcript → nothing to refresh) and on
//     usageDisplay='streaming';
//   - the tick reads fresh (breaks the 15s cost-reader throttle) and is
//     self-correcting (clears its own timer when state no longer qualifies).
describe('usageRefreshShouldRun (arm/clear predicate)', () => {
  function workingDs(): DaemonSession {
    const ds = makeDs();
    ds.lastScreenStatus = 'working';
    ds.streamCardId = 'om_live';
    ds.workerReady = true; // worker initialized (ZMX reports ready with port=0)
    ds.workerPort = null;  // ← no Web Terminal port on purpose
    ds.session.cliId = 'claude-code';
    return ds;
  }

  function liveCommentary(cliId: 'codex-app' | 'codex' | 'antigravity') {
    const config = { larkAppId: APP_ID, cliId, followUpReply: true, taskProgressInCard: true };
    getBotMock.mockReturnValue({ config } as any);
    const ds = workingDs();
    const worker = Object.assign(new EventEmitter(), {
      connected: true, killed: false, pid: 123, send: vi.fn(), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }) as any;
    ds.session.cliId = cliId;
    ds.worker = worker;
    ds.workerGeneration = ds.session.workerGeneration = 3;
    ds.currentTurnId = 'om_current';
    activate(ds);
    const sessionReply = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => replyCardTestDir, getActiveCount: () => 1, closeSession: vi.fn() } as any);
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 3);
    ds.replyExecutionStarts = new Map([[JSON.stringify([ds.currentTurnId, null]), { workerGeneration: 3, startedAtMs: Date.now() }]]);
    return { config, ds, worker, sessionReply };
  }

  it.each(['codex', 'antigravity'] as const)('keeps %s absorbed progress on the waiting card without a standalone reply', async cliId => {
    const { ds, worker, sessionReply } = liveCommentary(cliId);
    const answer = `${cliId}-waiting-absorbed-progress`;
    try {
      ds.currentTurnId = 'om_next';
      ds.captureIdentity = { workerGeneration: 3, revision: 1, turnId: 'om_current' };
      ds.streamCardDisplayTarget = { messageId: 'om_live', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_next' };
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_current', answer,
        replyUuid: 'waiting-preview', source: 'text', progress: true,
        antigravityProgress: cliId === 'antigravity' });
      await vi.waitFor(() => expect(buildStreamingCardMock.mock.calls.at(-1)?.[16]?.commentary).toEqual([answer]));
      expect(sessionReply).not.toHaveBeenCalled();
      if (cliId === 'antigravity') expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply_skipped', replyUuid: 'waiting-preview',
      }));
    } finally {
      worker.removeAllListeners();
    }
  });

  it.each(['codex-app', 'codex', 'antigravity', 'antigravity-preview'] as const)('patches the current card for %s commentary without sending a reply', async mode => {
    const cliId = mode === 'antigravity-preview' ? 'antigravity' : mode;
    const { ds, worker, sessionReply } = liveCommentary(cliId);
    try {
      const update = { type: 'codex_commentary', turnId: ds.currentTurnId, text: 'Found the missing batch' };
      const event = cliId === 'codex-app' ? update : {
        type: 'absorbed_reply', turnId: update.turnId, answer: update.text, replyUuid: 'preview',
        source: 'text', progress: true, antigravityProgress: mode === 'antigravity', backgroundProgress: mode === 'antigravity-preview',
      };
      worker.emit('message', event);
      worker.emit('message', event);
      await vi.waitFor(() => expect(buildStreamingCardMock.mock.calls.at(-1)?.[16]?.commentary).toEqual([update.text]));
      if (cliId === 'antigravity') expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply_skipped', replyUuid: 'preview',
      }));
      await vi.waitFor(() => expect(updateMessageMock.mock.calls.map(call => call[1])).toContain('om_live'));
      expect(sessionReply).not.toHaveBeenCalled();
    } finally {
      worker.removeAllListeners();
    }
  });

  it.each(['codex', 'antigravity'] as const)('cancels stale %s retries when switching to card updates', async cliId => {
    vi.useFakeTimers();
    const { ds, worker, config, sessionReply } = liveCommentary(cliId);
    try {
      sessionReply.mockRejectedValueOnce(new Error('network')).mockResolvedValue('om_sent');
      const event = { type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text', progress: true, antigravityProgress: cliId === 'antigravity' };
      config.taskProgressInCard = false;
      worker.emit('message', { ...event, answer: 'Earlier', replyUuid: 'old' });
      await vi.advanceTimersByTimeAsync(50);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      config.taskProgressInCard = true;
      worker.emit('message', { ...event, answer: 'New finding', replyUuid: 'new' });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(buildStreamingCardMock.mock.calls.some(call => call[16]?.commentary?.includes('New finding'))).toBe(true);
      expect(sessionReply).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      worker.removeAllListeners();
    }
  });

  it.each([
    { cliId: 'codex', backgroundProgress: false },
    { cliId: 'antigravity', backgroundProgress: true },
  ] as const)('keeps $cliId progress body-only while final answers retain context sharing', async ({ cliId, backgroundProgress }) => {
    const { ds, worker, config, sessionReply } = liveCommentary(cliId);
    try {
      config.taskProgressInCard = false;
      sessionReply.mockResolvedValue('om_sent');
      await setGroupContextSettings(APP_ID, ds.chatId, { enabled: true, allowHistoryLookup: true }, replyCardTestDir);
      const event = {
        type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text',
        antigravityProgress: cliId === 'antigravity',
      };
      worker.emit('message', { ...event, progress: true, backgroundProgress,
        answer: 'Progress body', replyUuid: 'progress-body-only' });
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
      await flush();
      // Antigravity final answers use the adopted folded-input route; its
      // non-adopted route admits only ordinary progress messages.
      if (cliId === 'antigravity') ds.adoptedFrom = { cliId: 'antigravity' } as any;
      worker.emit('message', { ...event, turnId: 'om_final_answer', progress: false, backgroundProgress: false,
        answer: 'Final answer', replyUuid: 'final-with-sharing' });
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
      await flush();

      const progressCard = JSON.parse(sessionReply.mock.calls[0]![1]);
      const finalCard = JSON.parse(sessionReply.mock.calls[1]![1]);
      const sharing = t('card.context_sharing.on', undefined, 'zh');
      expect(progressCard.body.elements).toHaveLength(1);
      expect(progressCard.body.elements[0]).toMatchObject({ tag: 'markdown', content: 'Progress body' });
      expect(JSON.stringify(progressCard)).not.toContain(sharing);
      expect(JSON.stringify(finalCard)).toContain(sharing);
    } finally {
      worker.removeAllListeners();
    }
  });

  it.each(['codex', 'antigravity'] as const)('does not let an empty cleaned progress cancel the older %s retry', async cliId => {
    vi.useFakeTimers();
    const { ds, worker, config, sessionReply } = liveCommentary(cliId);
    try {
      sessionReply.mockRejectedValueOnce(new Error('network')).mockResolvedValue('om_sent');
      const event = { type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text', progress: true, antigravityProgress: cliId === 'antigravity' };
      // First meaningful progress goes through the standalone retry path and
      // its first POST fails; the backoff retry must stay current.
      config.taskProgressInCard = false;
      worker.emit('message', { ...event, answer: 'Earlier meaningful', replyUuid: 'old' });
      await vi.advanceTimersByTimeAsync(50);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      // Card mode is on, but the new event is only a bridge sentinel that
      // cleans to empty. It must not bump the delivery epoch (which would
      // cancel the old retry) nor store an empty note.
      config.taskProgressInCard = true;
      worker.emit('message', { ...event, answer: 'BOTMUX_NOTHING_TO_SEND', replyUuid: 'empty' });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sessionReply).toHaveBeenCalledTimes(2);
      expect(sessionReply.mock.calls[1]?.[1]).toContain('Earlier meaningful');
      expect(buildStreamingCardMock.mock.calls.some(call => call[16]?.commentary?.length)).toBe(false);
    } finally {
      vi.useRealTimers();
      worker.removeAllListeners();
    }
  });

  it('repaints an accepted Codex commentary note while the card is stalled', async () => {
    const { ds, worker } = liveCommentary('codex-app');
    try {
      // liveUsagePublicationShouldRun only allows working; stalled otherwise
      // makes usageRefreshShouldRun false, yet the builder renders commentary
      // for stalled too, so the accepted note must still trigger a stateChange
      // repaint rather than waiting for a later working transition.
      ds.lastScreenStatus = 'stalled';
      worker.emit('message', { type: 'codex_commentary', turnId: ds.currentTurnId, text: 'Still finding' });
      await vi.waitFor(() => expect(buildStreamingCardMock.mock.calls.at(-1)?.[16]?.commentary)
        .toEqual(['Still finding']));
      await vi.waitFor(() => expect(updateMessageMock.mock.calls.map(call => call[1])).toContain('om_live'));
    } finally {
      worker.removeAllListeners();
    }
  });

  it('delivers the held Antigravity final after failed preview PATCH and disabling follow-ups', async () => {
    vi.useFakeTimers();
    const { ds, worker, config, sessionReply } = liveCommentary('antigravity');
    try {
      sessionReply.mockResolvedValue('om_sent');
      updateMessageMock.mockRejectedValueOnce(new Error('patch failed'));
      const event = { type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text', progress: true,
        answer: 'Held result', replyUuid: 'held', backgroundProgress: true };
      worker.emit('message', event);
      await vi.advanceTimersByTimeAsync(3000);
      expect(updateMessageMock).toHaveBeenCalled();
      expect(sessionReply).not.toHaveBeenCalled();
      config.followUpReply = false;
      worker.emit('message', { ...event, antigravityPreservedFinal: true });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_delivered', replyUuid: 'held' }));
    } finally {
      vi.useRealTimers();
      worker.removeAllListeners();
    }
  });

  it('never folds a preserved Antigravity final into the card while follow-up replies stay on', async () => {
    vi.useFakeTimers();
    const { ds, worker, sessionReply } = liveCommentary('antigravity');
    try {
      sessionReply.mockResolvedValue('om_sent');
      // Real worker tags background loss-prevention carriers with
      // antigravityPreservedFinal even when followUpReply is still on. Such a
      // carrier must keep its normal POST/ACK path, not become card-only prose.
      const event = { type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text', progress: true,
        answer: 'Authoritative held answer', replyUuid: 'held-live', backgroundProgress: true,
        antigravityPreservedFinal: true };
      worker.emit('message', event);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply_delivered', replyUuid: 'held-live',
      }));
      expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply_skipped', replyUuid: 'held-live',
      }));
    } finally {
      vi.useRealTimers();
      worker.removeAllListeners();
    }
  });

  it('removes the card note once the same background conclusion is delivered as a standalone carrier', async () => {
    const { ds, worker, sessionReply } = liveCommentary('antigravity');
    try {
      sessionReply.mockResolvedValue('om_sent');
      const preview = { type: 'absorbed_reply', turnId: ds.currentTurnId, source: 'text', progress: true,
        answer: 'Same substantive conclusion', replyUuid: 'dup-conclusion', backgroundProgress: true };
      worker.emit('message', preview);
      await vi.waitFor(() => expect(buildStreamingCardMock.mock.calls.at(-1)?.[16]?.commentary)
        .toEqual(['Same substantive conclusion']));
      // The transcript's loss-prevention carrier reopens the skipped uuid and
      // is POSTed as its own card. The card note must then be retired to avoid
      // showing the identical conclusion twice.
      worker.emit('message', { ...preview, antigravityPreservedFinal: true });
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => {
        const commentary = buildStreamingCardMock.mock.calls.at(-1)?.[16]?.commentary ?? [];
        expect(commentary).not.toContain('Same substantive conclusion');
      });
    } finally {
      worker.removeAllListeners();
    }
  });

  it('is true for a working, initialized, streaming, native-usage session even with no worker port (ZMX port=0)', () => {
    const ds = workingDs();
    expect(ds.workerPort).toBeNull();
    expect(usageRefreshShouldRun(ds)).toBe(true);
  });

  it('is false once the turn leaves working (idle / limited)', () => {
    const ds = workingDs();
    ds.lastScreenStatus = 'idle';
    expect(usageRefreshShouldRun(ds)).toBe(false);
    ds.lastScreenStatus = 'limited';
    expect(usageRefreshShouldRun(ds)).toBe(false);
  });

  it('is false with no live card or the POSTING sentinel', () => {
    const ds = workingDs();
    ds.streamCardId = undefined;
    expect(usageRefreshShouldRun(ds)).toBe(false);
    ds.streamCardId = '__posting__';
    expect(usageRefreshShouldRun(ds)).toBe(false);
  });

  it('is false before the worker has initialized', () => {
    const ds = workingDs();
    ds.workerReady = false;
    expect(usageRefreshShouldRun(ds)).toBe(false);
  });

  it('is false for a CLI without native usage (opencode/kimi/…)', () => {
    const ds = workingDs();
    ds.session.cliId = 'opencode';
    expect(usageRefreshShouldRun(ds)).toBe(false);
  });

  it('is false when usageDisplay is not streaming (footer / off)', () => {
    const ds = workingDs();
    resolveUsageDisplayMock.mockReturnValue('footer' as any);
    expect(usageRefreshShouldRun(ds)).toBe(false);
    resolveUsageDisplayMock.mockReturnValue('off' as any);
    expect(usageRefreshShouldRun(ds)).toBe(false);
    resolveUsageDisplayMock.mockReturnValue('streaming' as any);
  });
});

describe('refreshStreamingCardUsage (interval tick)', () => {
  function workingDs(): DaemonSession {
    const ds = makeDs();
    ds.lastScreenStatus = 'working';
    ds.streamCardId = 'om_live';
    ds.workerReady = true;
    ds.session.cliId = 'claude-code';
    return ds;
  }

  it('re-renders and PATCHes the live card while working', () => {
    const ds = workingDs();
    refreshStreamingCardUsage(ds);
    expect(buildStreamingCard).toHaveBeenCalledTimes(1);
    expect(updateMessageMock).toHaveBeenCalledWith(APP_ID, 'om_live', expect.any(String));
  });

  it('reads usage fresh so the 12s tick beats the 15s cost-reader throttle', () => {
    // The whole point of the tick is to break the reparse throttle: two ticks
    // inside one throttle window must both see the transcript as it is now.
    // The 17th buildStreamingCard arg is the streaming usage snapshot.
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'usage-fresh-')));
    const cliSessionId = 'usage-fresh-sid';
    const transcript = join(homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'), `${cliSessionId}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    const assistant = (id: string, input: number) => JSON.stringify({
      type: 'assistant',
      message: { id, model: 'claude-sonnet-4-20250514', usage: { input_tokens: input, output_tokens: 1 } },
    });
    writeFileSync(transcript, `${assistant('msg_a', 100)}\n`);
    const ds = workingDs();
    ds.workingDir = cwd;
    ds.session.cliSessionId = cliSessionId;

    refreshStreamingCardUsage(ds);
    appendFileSync(transcript, `${assistant('msg_b', 200)}\n`);
    refreshStreamingCardUsage(ds);

    const [first, second] = buildStreamingCardMock.mock.calls.map(call => call[16]);
    expect(first.tokens).toMatchObject({ inputTokens: 100 });
    expect(second.tokens).toMatchObject({ inputTokens: 300 });
    expect(USAGE_REFRESH_INTERVAL_MS).toBeLessThan(15_000);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('renders an empty terminal URL for a port=0 backend (ZMX) — no fake `:undefined` link', () => {
    // workingDs() has workerPort=null (ZMX reports ready without a Web Terminal).
    // The tick must use readableTerminalUrlFor (→ '') not raw buildTerminalUrl.
    const ds = workingDs();
    expect(ds.workerPort ?? null).toBeNull();
    refreshStreamingCardUsage(ds);
    const call = buildStreamingCardMock.mock.calls[0]!;
    expect(call[2]).toBe(''); // 3rd positional arg = read-only terminal URL
  });

  it('renders an empty terminal URL for a Web-Terminal backend that has no live worker port', () => {
    const ds = workingDs();
    ds.session.webPort = 9101; // persisted from a prior generation
    refreshStreamingCardUsage(ds);
    const call = buildStreamingCardMock.mock.calls[0]!;
    expect(call[2]).toBe('');
  });

  it('renders the read-only terminal URL for a live Web-Terminal backend (tmux/pty)', () => {
    const ds = workingDs();
    ds.worker = { killed: false } as any;
    ds.workerPort = 9101; // a real Web Terminal port
    refreshStreamingCardUsage(ds);
    const call = buildStreamingCardMock.mock.calls[0]!;
    expect(typeof call[2]).toBe('string');
    expect(call[2]).not.toBe('');
    expect(call[2]).toContain(`/s/${SESSION_ID}`);
  });

  it('is self-correcting: a tick that no longer qualifies clears its own timer and does not PATCH', () => {
    vi.useFakeTimers();
    const ds = workingDs();
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    // Turn settled between ticks without an explicit clear on this path.
    ds.lastScreenStatus = 'idle';
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);

    expect(updateMessageMock).not.toHaveBeenCalled();
    expect(ds.usageRefreshTimer).toBeUndefined();
  });

  it('does not PATCH during the new-turn handoff window (streamCardPending=true, old card still live)', () => {
    // beginNewTurn: live worker still `working`, OLD streamCardId still set, but
    // streamCardPending=true and currentTurnTitle already swapped to the new
    // turn. A stray tick must NOT PATCH the previous card with the new turn's
    // title. The shared timer stays armed for Dashboard SSE only.
    vi.useFakeTimers();
    const ds = workingDs();
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    ds.streamCardPending = true;             // handoff opened; streamCardId unchanged
    ds.currentTurnTitle = 'NEW TURN TITLE';
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);

    expect(updateMessageMock).not.toHaveBeenCalled();
    expect(ds.usageRefreshTimer).toBeDefined();
    ds.lastScreenStatus = 'idle';
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeUndefined();
  });
});

describe('syncUsageRefreshTimer (state-boundary arm/clear)', () => {
  function workingDs(): DaemonSession {
    const ds = makeDs();
    ds.lastScreenStatus = 'working';
    ds.streamCardId = 'om_live';
    ds.workerReady = true;
    ds.session.cliId = 'claude-code';
    return ds;
  }

  it('arms a repeating timer for a qualifying working turn and re-renders each interval with fresh usage', () => {
    vi.useFakeTimers();
    const ds = workingDs();
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    // Re-render (buildStreamingCard) is the per-tick signal: scheduleCardPatch
    // coalesces overlapping in-flight PATCHes, so updateMessage call count is not
    // a reliable per-tick counter under fake timers (the mock never resolves).
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);
    expect(buildStreamingCard).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);
    expect(buildStreamingCard).toHaveBeenCalledTimes(2);
  });

  it('clears the timer when the session no longer qualifies (idle)', () => {
    vi.useFakeTimers();
    const ds = workingDs();
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    ds.lastScreenStatus = 'idle';
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeUndefined();
  });

  it('does not arm for an unsupported CLI (no group-visible empty-usage PATCH storm)', () => {
    vi.useFakeTimers();
    const ds = workingDs();
    ds.session.cliId = 'opencode';
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeUndefined();
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS * 3);
    expect(buildStreamingCard).not.toHaveBeenCalled();
    expect(updateMessageMock).not.toHaveBeenCalled();
  });

  it('arms the shared SSE timer without rendering a card when usageDisplay is off', () => {
    vi.useFakeTimers();
    const ds = workingDs();
    resolveUsageDisplayMock.mockReturnValue('off' as any);
    try {
      syncUsageRefreshTimer(ds);
      expect(ds.usageRefreshTimer).toBeDefined();
      vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);
      expect(buildStreamingCard).not.toHaveBeenCalled();
      expect(updateMessageMock).not.toHaveBeenCalled();
    } finally {
      ds.lastScreenStatus = 'idle';
      syncUsageRefreshTimer(ds);
      expect(ds.usageRefreshTimer).toBeUndefined();
      resolveUsageDisplayMock.mockReturnValue('streaming' as any);
    }
  });

  it('re-arms after a CLI auto-restart (working card survives, worker re-readies)', () => {
    // Third authorized arm point: claude_exit rc<=3 sets workerReady=false and
    // restarts; the tick self-clears while uninitialized; on `ready` the old
    // still-working card is reused and syncUsageRefreshTimer must re-arm — the
    // post-restart screen_update is working→working and would otherwise never
    // reach the arm choke point.
    vi.useFakeTimers();
    const ds = workingDs();
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    // Worker exits/restarts: not initialized → the next tick self-clears.
    ds.workerReady = false;
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);
    expect(ds.usageRefreshTimer).toBeUndefined();

    // `ready` reuses the surviving working card and re-syncs.
    ds.workerReady = true;
    syncUsageRefreshTimer(ds);
    expect(ds.usageRefreshTimer).toBeDefined();

    // Now ticks resume even without a status edge (working→working).
    const before = buildStreamingCardMock.mock.calls.length;
    vi.advanceTimersByTime(USAGE_REFRESH_INTERVAL_MS);
    expect(buildStreamingCardMock.mock.calls.length).toBe(before + 1);
  });
});

// ─── Publication proof for display-toggle card restoration ──────────────────

describe('lastPublishedStreamingCardIdentity (publication proof)', () => {
  it('postTurnStartingCard records the exact posted card, nonce, route and turn generation', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 7;
    ds.streamCardPendingTurnId = 'om_turn_7';
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_turn_card_7');

    await expect(postTurnStartingCard(ds, sessionReply, 'om_turn_7')).resolves.toBe(true);

    expect(ds.lastPublishedStreamingCardIdentity).toEqual({
      messageId: 'om_turn_card_7',
      nonce: ds.streamCardNonce,
      sessionId: SESSION_ID,
      larkAppId: APP_ID,
      anchorId: sessionAnchorId(ds),
      runtimeKey: activeSessionKey(ds),
      turnGeneration: 7,
    });
  });

  it('a POST superseded by a newer turn is recorded under its own generation (never restorable for the newer turn)', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    ds.streamCardPending = true;
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPendingTurnId = 'om_turn_1';
    activate(ds);
    const resolvers: Array<(id: string) => void> = [];
    const sessionReply = vi.fn(() => new Promise<string>((resolve) => { resolvers.push(resolve); }));
    const posting = postTurnStartingCard(ds, sessionReply as any, 'om_turn_1');
    await Promise.resolve();
    expect(resolvers).toHaveLength(1);
    // Newer turn accepted while the first POST is in flight.
    ds.streamCardTurnGeneration = 2;
    ds.streamCardPendingTurnId = 'om_turn_2';
    resolvers[0]('om_turn_card_1');
    await posting;
    // First card committed, recorded under ITS generation; the successor's
    // POST is now in flight (sentinel), so nothing can restore card 1.
    expect(ds.lastPublishedStreamingCardIdentity).toMatchObject({ messageId: 'om_turn_card_1', turnGeneration: 1 });
    expect(ds.streamCardTurnGeneration).toBe(2);
    await flush();
    expect(resolvers).toHaveLength(2);
    resolvers[1]('om_turn_card_2');
    await flush();
    await flush();
    expect(ds.streamCardId).toBe('om_turn_card_2');
    expect(ds.lastPublishedStreamingCardIdentity).toMatchObject({ messageId: 'om_turn_card_2', turnGeneration: 2 });
  });

  it('postFreshStreamingCard (/card, legacy migration) records the proof', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    activate(ds);
    const sessionReply = vi.fn(async () => 'om_fresh_card');
    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(true);
    expect(ds.lastPublishedStreamingCardIdentity).toMatchObject({
      messageId: 'om_fresh_card', nonce: ds.streamCardNonce, sessionId: SESSION_ID,
    });
  });

  it('a failed POST does not record a proof', async () => {
    const ds = makeDs();
    ds.workerReady = true;
    activate(ds);
    const sessionReply = vi.fn(async () => { throw new Error('post failed'); });
    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(false);
    expect(ds.lastPublishedStreamingCardIdentity).toBeUndefined();
  });

  it('a withdrawn/expired PATCH of the proven card drops the proof; an unrelated card does not', async () => {
    const ds = makeDs();
    // The PATCH fence requires the session to retain its active registry slot.
    activate(ds);
    ds.streamCardId = 'om_PROVEN';
    ds.streamCardNonce = 'nonce';
    ds.lastPublishedStreamingCardIdentity = {
      messageId: 'om_PROVEN', nonce: 'nonce', sessionId: SESSION_ID, larkAppId: APP_ID,
      anchorId: sessionAnchorId(ds), runtimeKey: activeSessionKey(ds), turnGeneration: 0,
    };
    updateMessageMock.mockImplementationOnce(async () => { throw new MessageUpdateExpiredError('om_OTHER'); });
    ds.streamCardId = 'om_OTHER';
    scheduleCardPatch(ds, '{"a":1}');
    await flush();
    expect(ds.lastPublishedStreamingCardIdentity?.messageId).toBe('om_PROVEN');

    ds.streamCardId = 'om_PROVEN';
    updateMessageMock.mockImplementationOnce(async () => { throw new MessageWithdrawnError('om_PROVEN'); });
    scheduleCardPatch(ds, '{"a":2}');
    await flush();
    expect(ds.streamCardId).toBeUndefined();
    expect(ds.lastPublishedStreamingCardIdentity).toBeUndefined();
  });

  it('tracks the exact in-flight PATCH target and clears it in finally (pendingCardId is not evidence)', async () => {
    const ds = makeDs();
    ds.streamCardId = 'om_TARGET';
    let resolvePatch!: () => void;
    updateMessageMock.mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePatch = resolve; }));
    scheduleCardPatch(ds, '{"a":1}');
    expect(ds.pendingCardId).toBeUndefined();
    expect(ds.cardPatchInFlight).toBe(true);
    expect(ds.cardPatchInFlightMessageId).toBe('om_TARGET');
    resolvePatch();
    await flush();
    expect(ds.cardPatchInFlight).toBe(false);
    expect(ds.cardPatchInFlightMessageId).toBeUndefined();
  });

  it('strict restore helper: exact proof restores; same nonce on another message does not', () => {
    const ds = makeDs();
    ds.scope = 'chat';
    ds.streamCardNonce = 'nonce_N';
    ds.streamCardTurnGeneration = 2;
    activate(ds);
    ds.lastPublishedStreamingCardIdentity = {
      messageId: 'om_A', nonce: 'nonce_N', sessionId: SESSION_ID, larkAppId: APP_ID,
      anchorId: sessionAnchorId(ds), runtimeKey: activeSessionKey(ds), turnGeneration: 2,
    };
    const claim = { clickedNonce: 'nonce_N', actionSessionId: SESSION_ID, actionRootId: sessionAnchorId(ds) };
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_B' })).toBe(false);
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A', clickedNonce: undefined })).toBe(false);
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A', actionSessionId: undefined })).toBe(false);
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A', actionRootId: 'om_root_other' })).toBe(false);
    // Registry not owned → refused.
    setActiveSessionsRegistry(new Map());
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A' })).toBe(false);
    activate(ds);
    ds.cardPatchInFlight = true;
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A' })).toBe(false);
    ds.cardPatchInFlight = false;
    expect(restoreStreamingCardIdentityFromProof(ds, { ...claim, messageId: 'om_A' })).toBe(true);
    expect(ds.streamCardId).toBe('om_A');
    // Never overwrites an existing id (including the POST sentinel).
    expect(canRestoreStreamingCardIdentity(ds, { ...claim, messageId: 'om_A' })).toBe(false);
  });
});
