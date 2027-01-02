/**
 * Tests for adopt-related card actions: disconnect, takeover, and adopt_select dropdown.
 *
 * Covers:
 *   1. disconnect should kill worker and remove session
 *   2. takeover should kill adopt worker, clear adoptedFrom, forkWorker with resume
 *   3. takeover without sessionId should show error
 *   4. adopt_select dropdown should call startAdoptSession
 *   5. adopt_select with expired target should show error
 *
 * Run:  pnpm vitest run test/session-adopt.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, openSync, closeSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ─── Mocks ────────────────────────────────────────────────────────────────

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getMessageDetail: vi.fn(async () => ({
    items: [{ chat_id: 'oc_chat', thread_id: 'omt_adopt_picker' }],
  })),
  getChatInfo: vi.fn(),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  },
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(
    (_sid: string, _rid: string, _url: string, _title: string, content: string, status: string, _cliId: string, expanded?: boolean, cardNonce?: string) =>
      JSON.stringify({ type: 'streaming', expanded: !!expanded, content, status, cardNonce }),
  ),
  buildSessionCard: vi.fn(
    (_sid: string, _rid: string, _url: string, _title: string, _cliId: string) =>
      JSON.stringify({ type: 'session', url: _url }),
  ),
  buildAdoptSelectCard: vi.fn(() => JSON.stringify({ type: 'adopt_select' })),
  // Confirm path dynamically imports adoptLiveKey to map a freshly-discovered
  // session back to the clicked entry_key — mirror the real key format.
  // zellij is pid-AGNOSTIC on purpose (see adoptLiveKey doc / fix 57dcbebbb):
  // the key must stay stable across a render→confirm pid shift.
  adoptLiveKey: vi.fn((s: any) =>
    'orcaTerminalHandle' in s
      ? `live:orca:${s.orcaTerminalHandle}`
      : 'zellijPaneId' in s
      ? `live:zellij:${s.zellijSession}/${s.zellijPaneId}`
      : `live:tmux:${s.tmuxTarget}:${s.cliPid}`,
  ),
  buildCodexAppThreadSelectCard: vi.fn(() => JSON.stringify({ type: 'codex_app_thread_select' })),
  buildAdoptBlockedCard: vi.fn((rootId: string, sessionId: string, cliId?: string) => JSON.stringify({
    type: 'adopt_blocked',
    elements: [{ tag: 'action', actions: [{ tag: 'button', value: { action: 'close', root_id: rootId, session_id: sessionId, cli_id: cliId ?? 'claude-code' } }] }],
  })),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    resolvedBlockedUsers: [],
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => 'feishu'),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'pty', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(),
  getOwnedSession: vi.fn(),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  listSessions: vi.fn(() => []),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  collectBotmuxSessionIdentities: vi.fn(() => new Set<string>()),
}));

// Resume-confirm tests swap in a fake on-disk store (`resumeStore.list`); while
// it is unset every adapter is the real one.
const resumeStore = vi.hoisted(() => ({
  list: undefined as undefined | ((opts: { limit: number; exclude?: ReadonlySet<string> }) => Promise<any[]>),
}));
vi.mock('../src/adapters/cli/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/cli/registry.js')>();
  return {
    ...actual,
    createCliAdapterSync: ((...args: Parameters<typeof actual.createCliAdapterSync>) => {
      const adapter = actual.createCliAdapterSync(...args);
      if (resumeStore.list) adapter.listResumableSessions = resumeStore.list;
      return adapter;
    }) as typeof actual.createCliAdapterSync,
  };
});

// Live-picker expiry cases need an empty discovery result; all other tests keep
// the real discovery implementation through this static, controllable mock.
const liveDiscovery = vi.hoisted(() => ({ empty: false }));
vi.mock('../src/core/session-discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/session-discovery.js')>();
  return {
    ...actual,
    discoverAdoptableSessions: vi.fn((...args: Parameters<typeof actual.discoverAdoptableSessions>) =>
      liveDiscovery.empty ? [] : actual.discoverAdoptableSessions(...args)),
    discoverAdoptableSessionByTarget: vi.fn((...args: Parameters<typeof actual.discoverAdoptableSessionByTarget>) =>
      liveDiscovery.empty ? undefined : actual.discoverAdoptableSessionByTarget(...args)),
    excludeOwnedHerdrAdoptTargets: vi.fn((...args: Parameters<typeof actual.excludeOwnedHerdrAdoptTargets>) =>
      liveDiscovery.empty ? args[0] : actual.excludeOwnedHerdrAdoptTargets(...args)),
  };
});

vi.mock('../src/services/codex-app-threads.js', () => ({
  listCodexAppThreads: vi.fn(async () => []),
}));

vi.mock('../src/core/worker-pool.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return {
    ...orig,
    forkWorker: vi.fn(),
    forkAdoptWorker: vi.fn(),
    killWorker: vi.fn(),
    initWorkerPool: vi.fn(),
    // The disconnect card action delegates to the authoritative closeSession.
    // The real one awaits a worker close-fence (never resolves under a mock
    // worker) and persistent-backing teardown, so model its observable
    // contract instead: kill the worker, persist the close (owner-scoped),
    // and evict from the shared registry.
    closeSession: vi.fn(async (sessionId: string) => {
      const store = await import('../src/services/session-store.js');
      const reg = orig.getActiveSessionsRegistry?.();
      let hadLiveWorker = false;
      if (reg) {
        for (const [k, v] of reg as Map<string, any>) {
          if (v?.session?.sessionId === sessionId) {
            hadLiveWorker = !!v.worker && !v.worker.killed;
            try { v.worker?.send?.({ type: 'close' }); } catch { /* mock */ }
            (reg as Map<string, any>).delete(k);
            break;
          }
        }
      }
      const stored = store.getOwnedSession(sessionId);
      if (stored && stored.status !== 'closed') {
        store.closeSession(sessionId, { cleanupBridgeMarkers: !hadLiveWorker });
      }
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: !!stored };
    }),
  };
});

vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  ensureSessionWhiteboard: vi.fn(),
  buildNewTopicPrompt: vi.fn(() => 'mock-prompt'),
  expandHome: vi.fn((p: string) => p),
  getProjectScanDir: vi.fn(() => '/tmp'),
  getProjectScanDirs: vi.fn(() => ['/tmp']),
  getAvailableBots: vi.fn(async () => []),
  rememberLastCliInput: vi.fn((ds: any, userPrompt: string, cliInput: string) => {
    ds.lastUserPrompt = userPrompt;
    ds.lastCliInput = cliInput;
  }),
  persistStreamCardState: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

// The /adopt picker's live-name enrichment shells out to herdr and reads
// ~/.claude transcripts; keep it out of these tests (pass sessions through).
vi.mock('../src/services/adopt-live-enrich.js', () => ({
  enrichAdoptLiveSessions: vi.fn(async (sessions: unknown[]) => sessions),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

// ─── Imports ──────────────────────────────────────────────────────────────

import { handleCardAction, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import { closeSession, killWorker, forkWorker, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { deleteMessage, getMessageDetail } from '../src/im/lark/client.js';
import { getBot } from '../src/bot-registry.js';
import { listCodexAppThreads } from '../src/services/codex-app-threads.js';
import { rememberNamedPicker } from '../src/services/codex-named-adopt.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import { sessionKey } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import type { DaemonSession } from '../src/core/types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────

const APP_ID = 'app_test';
const ROOT_ID = 'om_root_adopt';

function makeDaemonSession(overrides?: Partial<DaemonSession>): DaemonSession {
  return {
    session: {
      sessionId: 'uuid-adopt-test',
      rootMessageId: ROOT_ID,
      chatId: 'oc_chat',
      title: 'Adopt Test',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
    },
    worker: { killed: false, send: vi.fn(), once: vi.fn() } as any,
    workerPort: 8080,
    workerToken: 'tok_secret',
    larkAppId: APP_ID,
    chatId: 'oc_chat',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    ...overrides,
  };
}

function makeDeps(activeSessions: Map<string, DaemonSession>): CardHandlerDeps {
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'om_reply_1'),
    lastRepoScan: new Map(),
  };
}

function makeMixedPersonalLaneSessions() {
  const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT_ID, 'read-only');
  const lane = makeDaemonSession({ worker: null });
  lane.session.sessionId = 'uuid-read-only-lane';
  lane.session.personalSubstituteSessionLane = 'read-only';
  lane.session.substituteReadOnly = { schemaVersion: 1, external: false, trust: 'internal' };
  lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
  const legacy = makeDaemonSession({ worker: null });
  legacy.session.sessionId = 'uuid-unrestricted-legacy';
  const sessions = new Map<string, DaemonSession>([
    [sessionKey(ROOT_ID, APP_ID), legacy],
    [sessionKey(runtimeRoutingAnchor, APP_ID), lane],
  ]);
  return { lane, legacy, sessions, deps: makeDeps(sessions) };
}

function makeDisconnectEvent(rootId: string, operatorOpenId = 'ou_user') {
  return {
    action: { value: { action: 'disconnect', root_id: rootId } },
    operator: { open_id: operatorOpenId },
  };
}

function makeTakeoverEvent(rootId: string, operatorOpenId = 'ou_user') {
  return {
    action: { value: { action: 'takeover', root_id: rootId } },
    operator: { open_id: operatorOpenId },
  };
}

function makeAdoptSelectEvent(rootId: string, entryKey: string, operatorOpenId = 'ou_user') {
  // V2 picker: confirm carries the synthetic entry_key (live:<adoptTargetKey>
  // or resume:<cliSessionId>) rather than a JSON-encoded option string.
  return {
    action: {
      value: { action: 'adopt_confirm', entry_key: entryKey, root_id: rootId },
    },
    operator: { open_id: operatorOpenId },
    context: { open_message_id: 'om_card_msg' },
  };
}

function makeCodexAppThreadSelectEvent(rootId: string, selectedValue: string, operatorOpenId = 'ou_user') {
  return {
    action: {
      option: selectedValue,
      value: { key: 'codex_app_thread_select', root_id: rootId },
    },
    operator: { open_id: operatorOpenId },
    context: { open_message_id: 'om_card_msg' },
  };
}

function makeAntigravitySharedSelectEvent(rootId: string, selectedValue: string, operatorOpenId = 'ou_user') {
  return {
    action: {
      option: selectedValue,
      value: { key: 'antigravity_shared_conv_select', root_id: rootId },
    },
    operator: { open_id: operatorOpenId },
    context: { open_message_id: 'om_card_msg' },
  };
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe('Adopt card actions', () => {
  beforeEach(() => {
    liveDiscovery.empty = false;
    vi.clearAllMocks();
    vi.mocked(getBot).mockReturnValue({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [],
      resolvedBlockedUsers: [],
      botOpenId: 'ou_bot',
    } as any);
    vi.mocked(listCodexAppThreads).mockResolvedValue([]);
    vi.mocked(getMessageDetail).mockResolvedValue({
      items: [{ chat_id: 'oc_chat', thread_id: 'omt_adopt_picker' }],
    });
  });
  afterEach(() => {
    liveDiscovery.empty = false;
  });

  // ── Disconnect ──────────────────────────────────────────────────────────

  describe('disconnect action', () => {
    it('should kill worker, close session, and remove from activeSessions', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: '0:1.0',
          originalCliPid: 12345,
          cwd: '/home/user/project',
        },
      });
      const sessions = new Map<string, DaemonSession>();
      const sKey = sessionKey(ROOT_ID, APP_ID);
      sessions.set(sKey, ds);
      const deps = makeDeps(sessions);
      const worker = ds.worker as any;
      vi.mocked(sessionStore.getSession).mockReturnValue(ds.session);
      // The authoritative worker-pool closeSession consults getOwnedSession
      // (owner-scoped) to decide whether to persist the close.
      vi.mocked(sessionStore.getOwnedSession).mockReturnValue(ds.session);
      setActiveSessionsRegistry(sessions);

      try {
        await handleCardAction(makeDisconnectEvent(ROOT_ID), deps, APP_ID);

        expect(worker.send).toHaveBeenCalledWith({ type: 'close' });
        // A live adopt worker → closeSession persists with cleanupBridgeMarkers:false.
        expect(sessionStore.closeSession).toHaveBeenCalledWith('uuid-adopt-test', { cleanupBridgeMarkers: false });
        expect(sessions.has(sKey)).toBe(false);
        expect(deps.sessionReply).toHaveBeenCalledWith(
          ROOT_ID,
          expect.stringContaining('断开'),
          undefined,
          APP_ID,
        );
      } finally {
        setActiveSessionsRegistry(new Map());
      }
    });

    it('should be a no-op when session does not exist', async () => {
      const sessions = new Map<string, DaemonSession>();
      const deps = makeDeps(sessions);

      await handleCardAction(makeDisconnectEvent(ROOT_ID), deps, APP_ID);

      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.closeSession).not.toHaveBeenCalled();
    });

    it('does not report disconnect success when the close result carries a residual', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: '0:1.0',
          originalCliPid: 12345,
          cwd: '/home/user/project',
        },
      });
      const sessions = new Map<string, DaemonSession>([
        [sessionKey(ROOT_ID, APP_ID), ds],
      ]);
      const deps = makeDeps(sessions);
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'local_subtree_boundary_unproven' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCardAction(makeDisconnectEvent(ROOT_ID), deps, APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('未能确认完全断开');
      expect(reply).not.toContain('已断开');
    });
  });

  // ── Takeover ────────────────────────────────────────────────────────────

  describe('takeover action (legacy button — disabled in v3 bridge)', () => {
    // The v3 adopt-bridge refactor retired the legacy "接管" button:
    // bridge mode forwards Claude's final answers via the transcript
    // watcher without killing or replacing the user's CLI. New cards no
    // longer render the button (showTakeover=false in worker-pool), but
    // historical PATCHed cards may still expose it — the handler must
    // refuse the action so a stray click can't kill the user's CLI.

    it('legacy takeover with sessionId is now a no-op (no kill / no fork)', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: '0:1.0',
          originalCliPid: 12345,
          sessionId: 'claude-session-xyz',
          cliId: 'claude-code',
          cwd: '/home/user/project',
          paneCols: 200,
          paneRows: 50,
        },
      });
      const sessions = new Map<string, DaemonSession>();
      const sKey = sessionKey(ROOT_ID, APP_ID);
      sessions.set(sKey, ds);
      const deps = makeDeps(sessions);

      await handleCardAction(makeTakeoverEvent(ROOT_ID), deps, APP_ID);

      // Critically: must NOT kill worker, must NOT fork a new one,
      // must NOT touch adoptedFrom or session id.
      expect(killWorker).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.adoptedFrom).toBeDefined();
      expect(ds.session.sessionId).toBe('uuid-adopt-test');
      expect(sessionStore.closeSession).not.toHaveBeenCalled();

      // Should reply with the deprecation notice
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('停用'),
        undefined,
        APP_ID,
      );
    });

    it('legacy takeover without sessionId is also a no-op', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: '0:1.0',
          originalCliPid: 12345,
          cwd: '/home/user/project',
        },
      });
      const sessions = new Map<string, DaemonSession>();
      const sKey = sessionKey(ROOT_ID, APP_ID);
      sessions.set(sKey, ds);
      const deps = makeDeps(sessions);

      await handleCardAction(makeTakeoverEvent(ROOT_ID), deps, APP_ID);

      expect(killWorker).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('should be a no-op when session has no adoptedFrom', async () => {
      const ds = makeDaemonSession(); // No adoptedFrom
      const sessions = new Map<string, DaemonSession>();
      const sKey = sessionKey(ROOT_ID, APP_ID);
      sessions.set(sKey, ds);
      const deps = makeDeps(sessions);

      await handleCardAction(makeTakeoverEvent(ROOT_ID), deps, APP_ID);

      // takeover guard: ds.adoptedFrom is falsy, so handler is skipped
      expect(killWorker).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
    });
  });

  // ── adopt_confirm (V2 picker) ─────────────────────────────────────────

  describe('adopt_confirm (live)', () => {
    it('should show error when target CLI has exited', async () => {
      // Force empty discovery to model a target that has exited.
      liveDiscovery.empty = true;

      const ds = makeDaemonSession();
      const sessions = new Map<string, DaemonSession>();
      const sKey = sessionKey(ROOT_ID, APP_ID);
      sessions.set(sKey, ds);
      const deps = makeDeps(sessions);

      // entry_key format = "live:" + adoptTargetKey = "live:tmux:0:1.0:99999".
      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, 'live:tmux:0:1.0:99999'), deps, APP_ID);
      await flush();

      expect(getMessageDetail).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('已退出'),
        undefined,
        APP_ID,
        undefined,
        { replyTarget: { mode: 'thread', rootMessageId: 'om_card_msg' } },
      );
      expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
    });

    it('falls back to the legacy route when the picker placement probe fails', async () => {
      liveDiscovery.empty = true;
      vi.mocked(getMessageDetail).mockRejectedValueOnce(new Error('placement unavailable'));
      const sessions = new Map<string, DaemonSession>();
      sessions.set(sessionKey(ROOT_ID, APP_ID), makeDaemonSession());
      const deps = makeDeps(sessions);

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, 'live:tmux:0:1.0:99999'), deps, APP_ID);
      await flush();

      expect(deps.sessionReply).toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[5]).toBeUndefined();
      expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
    });

    it('freezes a top-level picker confirmation to its trusted chat', async () => {
      liveDiscovery.empty = true;
      vi.mocked(getMessageDetail).mockResolvedValueOnce({ items: [{ chat_id: 'oc_chat' }] });
      const sessions = new Map<string, DaemonSession>();
      sessions.set(sessionKey(ROOT_ID, APP_ID), makeDaemonSession());
      const deps = makeDeps(sessions);

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, 'live:tmux:0:1.0:99999'), deps, APP_ID);
      await flush();

      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[5]).toEqual({
        replyTarget: { mode: 'plain', chatId: 'oc_chat' },
      });
    });

    it('should return early when entry_key or rootId is missing', async () => {
      const sessions = new Map<string, DaemonSession>();
      const deps = makeDeps(sessions);

      const event = {
        action: {
          value: { action: 'adopt_confirm', entry_key: 'live:tmux:0:1.0:123' }, // No root_id
        },
        operator: { open_id: 'ou_user' },
      };

      await handleCardAction(event, deps, APP_ID);
      await flush();

      // Should silently return without error
      expect(killWorker).not.toHaveBeenCalled();
    });
  });

  describe('opt-in Codex adopt history', () => {
    let root: string;
    let daemonHome: string;
    let desktopHome: string;
    let overrideHome: string;
    let originalHome: string | undefined;
    let trackedCacheKeys: Set<string>;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'botmux-adopt-homes-'));
      daemonHome = join(root, 'daemon');
      desktopHome = join(root, 'desktop');
      overrideHome = join(root, 'override');
      trackedCacheKeys = new Set();
      originalHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = daemonHome;
      liveDiscovery.empty = true;
      // These stores contain standalone CLI history, not an owned Botmux session.
      vi.mocked(sessionStore.getOwnedSession).mockReturnValue(undefined);
      vi.mocked(sessionStore.listSessions).mockReturnValue([]);
      // Real rollouts in disjoint stores: a nonempty picker alone is not proof.
      for (const [home, id] of [
        [daemonHome, 'daemon-only'], [desktopHome, 'desktop-only'], [overrideHome, 'override-only'],
      ]) {
        const day = join(home, 'sessions', '2026', '12', '29');
        mkdirSync(day, { recursive: true });
        writeFileSync(join(day, 'rollout-' + id + '.jsonl'), [
          { type: 'session_meta', payload: { id, cwd: root } },
          { type: 'event_msg', payload: { type: 'user_message', message: id } },
        ].map(record => JSON.stringify(record)).join('\n') + '\n');
      }
    });
    afterEach(async () => {
      const { clearAdoptCandidates } = await import('../src/services/adopt-picker.js');
      for (const key of trackedCacheKeys) clearAdoptCandidates(key);
      if (originalHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalHome;
      rmSync(root, { recursive: true, force: true });
    });

    function setup(override?: string, launchHome = desktopHome) {
      const bot = getBot(APP_ID);
      vi.mocked(getBot).mockReturnValue({ ...bot, config: { ...bot.config, cliId: 'codex',
        cliConfigDir: launchHome, codexAdoptHistoryDir: override } });
      const ds = makeDaemonSession();
      ds.session.cliId = 'codex';
      const deps = makeDeps(new Map([[sessionKey(ROOT_ID, APP_ID), ds]]));
      return { ds, deps };
    }
    // Mirror the production cache identity: managed launch env when unset,
    // explicit source when configured (including the invalid-source sentinel).
    async function cacheKey(deps: CardHandlerDeps) {
      const { adoptPickerCacheKey } = await import('../src/services/adopt-picker.js');
      const { resolveAdoptDiscoveryEnv } = await import('../src/core/session-env-resolve.js');
      const { codexAdoptHistorySource } = await import('../src/services/codex-adopt-history.js');
      const bot = getBot(APP_ID).config;
      const ds = deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID));
      const adoptEnv = resolveAdoptDiscoveryEnv(process.env, bot, ds?.session);
      const source = codexAdoptHistorySource(bot, ds);
      const pickerEnv = bot.cliId === 'codex' && source !== null ? { ...adoptEnv, CODEX_HOME: source ?? '' } : adoptEnv;
      const key = adoptPickerCacheKey(ROOT_ID, bot.cliId, ds, pickerEnv);
      trackedCacheKeys.add(key);
      return key;
    }
    async function render(
      deps: CardHandlerDeps,
      callback: boolean,
      sink: { response?: unknown } = {},
    ) {
      const { getCachedAdoptCandidates, clearAdoptCandidates } = await import('../src/services/adopt-picker.js');
      if (callback) {
        clearAdoptCandidates(await cacheKey(deps));
        sink.response = await handleCardAction({
          action: { value: { action: 'adopt_page', root_id: ROOT_ID, page: 0 } },
          operator: { open_id: 'ou_user' }, context: { open_message_id: 'om_card_msg' },
        }, deps, APP_ID);
      } else {
        const { handleCommand } = await import('../src/core/command-handler.js');
        await handleCommand('/adopt', ROOT_ID, { messageId: 'om_test', rootId: ROOT_ID,
          senderId: 'ou_user', senderType: 'user', msgType: 'text', content: '/adopt', createTime: '0' },
        { ...deps, getActiveCount: () => 1 }, APP_ID);
      }
      return getCachedAdoptCandidates(await cacheKey(deps), Date.now())?.resumable.map(row => row.cliSessionId);
    }
    // Exercise the actual button payload, not a key manufactured by the test.
    async function confirmButton(deps: CardHandlerDeps, id: string) {
      const cards = await import('../src/im/lark/card-builder.js');
      const real = await vi.importActual<typeof cards>('../src/im/lark/card-builder.js');
      vi.mocked(cards.buildAdoptSelectCard)
        .mockImplementationOnce(real.buildAdoptSelectCard)
        .mockImplementationOnce(real.buildAdoptSelectCard);
      await render(deps, false);
      const first = JSON.parse(vi.mocked(deps.sessionReply).mock.calls.at(-1)![1]);
      const click = (value: Record<string, unknown>) => ({
        action: { value }, operator: { open_id: 'ou_user' }, context: { open_message_id: 'om_card_msg' },
      });
      function button(o: any, action: string): Record<string, unknown> | undefined {
        if (!o || typeof o !== 'object') return;
        if (o.type === 'callback' && o.value?.action === action
            && (o.value.entry_key === 'resume:' + id || o.value.entry_key?.endsWith('/' + id))) return o.value;
        for (const v of Object.values(o)) { const found = button(v, action); if (found) return found; }
      }
      const select = button(first, 'adopt_pick');
      expect(select).toBeDefined();
      const selected = await handleCardAction(click(select!), deps, APP_ID);
      const confirm = button(selected, 'adopt_confirm');
      expect(confirm).toBeDefined();
      return click(confirm!);
    }

    describe.each(['direct', 'confirm'] as const)('Codex exact history ID via %s', path => {
      function addRollout(index: number) {
        const id = '019ebfca-4b59-7131-a924-' + String(index).padStart(12, '0');
        const file = join(desktopHome, 'sessions', '2026', '12', '29', `rollout-2026-12-29T00-00-00-${id}.jsonl`);
        writeFileSync(file, [
          { type: 'session_meta', payload: { id, cwd: desktopHome } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'external task ' + index } },
        ].map(row => JSON.stringify(row)).join('\n') + '\n');
        const stamp = 1_750_000_000 + index;
        utimesSync(file, stamp, stamp);
        return id;
      }

      async function select(deps: CardHandlerDeps, id: string) {
        if (path === 'confirm') {
          const button = await confirmButton(deps, id);
          return () => handleCardAction(button, deps, APP_ID);
        }
        const { handleCommand } = await import('../src/core/command-handler.js');
        return () => handleCommand('/adopt', ROOT_ID, { messageId: 'om_direct', rootId: ROOT_ID,
          senderId: 'ou_user', senderType: 'user', msgType: 'text', content: '/adopt ' + id, createTime: '0' },
        { ...deps, getActiveCount: () => 1 }, APP_ID);
      }

      it.each([false, true])('imports a session beyond the newest 20 (explicit home=%s)', async explicit => {
        const { ds, deps } = setup(explicit ? desktopHome : undefined);
        // Include the existing fixture in the ordering so the target lands at position 21.
        utimesSync(join(desktopHome, 'sessions', '2026', '12', '29', 'rollout-desktop-only.jsonl'), 1, 1);
        const target = addRollout(1);
        const submit = await select(deps, target);
        for (let i = 2; i <= 21; i++) addRollout(i);
        const listed = await render(deps, false);
        expect(listed).toHaveLength(20);
        expect(listed).not.toContain(target);

        await submit();
        expect(ds.session.cliSessionId).toBe(target);
        expect(ds.session.workingDir).toBe(desktopHome);
        expect(forkWorker).toHaveBeenCalledTimes(1);
        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.anything());
      });

      it('still excludes a history ID that became managed before admission', async () => {
        const { ds, deps } = setup(desktopHome);
        const target = addRollout(1);
        const submit = await select(deps, target);
        vi.mocked(sessionStore.collectBotmuxSessionIdentities).mockReturnValueOnce(new Set([target]));
        await submit();
        expect(ds.session.cliSessionId).toBeUndefined();
        expect(forkWorker).not.toHaveBeenCalled();
      });
    });

    async function setupExpiredConfirm(id: string, cliPid: number) {
      const { ds, deps } = setup(desktopHome);
      const day = join(desktopHome, 'sessions', '2026', '12', '29');
      mkdirSync(day, { recursive: true });
      const file = join(day, `rollout-2026-12-29T10-00-00-${id}.jsonl`);
      writeFileSync(file, [
        { type: 'session_meta', payload: { id, cwd: desktopHome } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'external task live check' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      utimesSync(file, 1_750_000_000, 1_750_000_000);
      const button = await confirmButton(deps, id);
      const { clearAdoptCandidates } = await import('../src/services/adopt-picker.js');
      clearAdoptCandidates(await cacheKey(deps));
      const discovery = await import('../src/core/session-discovery.js');
      vi.mocked(discovery.discoverAdoptableSessions).mockImplementationOnce(() => [{
        source: 'tmux',
        sessionId: id,
        tmuxTarget: 'probe:0.0',
        cliPid,
        cwd: desktopHome,
        paneCols: 80,
        paneRows: 24,
        lastOutputAt: Date.now(),
        title: 'live probe',
        cliId: 'codex',
      }] as any);
      return { ds, deps, button, file };
    }

    it('rechecks live panes after the confirm snapshot expires before resume import', async () => {
      const id = '019ebfca-4b59-7131-a924-000000000078';
      const { ds, deps, button, file } = await setupExpiredConfirm(id, process.pid);
      const fd = openSync(file, 'r');
      try {
        await handleCardAction(button, deps, APP_ID);
      } finally {
        closeSync(fd);
      }

      // A same-id pane is live (resolved through real open fds): do not resume-import.
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(deps.sessionReply.mock.calls.at(-1)?.[1]).toMatch(/已被占用|already in use/i);
    });

    it('stops confirm and keeps the card when a live Codex fd table cannot be enumerated', async () => {
      const id = '019ebfca-4b59-7131-a924-000000000079';
      const { ds, deps, button } = await setupExpiredConfirm(id, 99_999_999);
      vi.mocked(deleteMessage).mockClear();
      await handleCardAction(button, deps, APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(deps.sessionReply.mock.calls.at(-1)?.[1])
        .toMatch(/暂时无法确认|Unable to verify/i);
      // The stale card is retained so the user can retry after re-running /adopt.
      expect(deleteMessage).not.toHaveBeenCalled();
    });

    it('blocks a confirm on a fresh snapshot whose first render could not enumerate Codex fds', async () => {
      const { ds, deps } = setup(desktopHome);
      const id = '019ebfca-4b59-7131-a924-000000000080';
      const day = join(desktopHome, 'sessions', '2026', '12', '29');
      mkdirSync(day, { recursive: true });
      const file = join(day, `rollout-2026-12-29T10-01-00-${id}.jsonl`);
      writeFileSync(file, [
        { type: 'session_meta', payload: { id, cwd: desktopHome } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'fresh snapshot live check' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      const discovery = await import('../src/core/session-discovery.js');
      // First render lists the history (plain picker ignores the flag) but the
      // dead pid makes live rollout enumeration fail closed.
      vi.mocked(discovery.discoverAdoptableSessions).mockImplementationOnce(() => [{
        source: 'tmux', tmuxTarget: 'probe:0.0', cliPid: 99_999_999,
        cwd: desktopHome, paneCols: 80, paneRows: 24, lastOutputAt: Date.now(),
        title: 'dead codex pane', cliId: 'codex',
      }] as any);

      // confirmButton renders /adopt, selects the row and returns the confirm click.
      const button = await confirmButton(deps, id);
      await handleCardAction(button, deps, APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(deps.sessionReply.mock.calls.at(-1)?.[1])
        .toMatch(/暂时无法确认|Unable to verify/i);
    });

    it.each([false, true])('does not relabel an in-flight scan after clearing the override (callback=%s)', async callback => {
      const { deps } = setup(overrideHome);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { enrichAdoptLiveSessions } = await import('../src/services/adopt-live-enrich.js');
      vi.mocked(enrichAdoptLiveSessions).mockImplementationOnce(async sessions => {
        started.resolve(); await release.promise; return sessions;
      });
      const responseSink: { response?: unknown } = {};
      const pending = render(deps, callback, responseSink);
      await started.promise;
      delete getBot(APP_ID).config.codexAdoptHistoryDir;
      release.resolve();
      expect(await pending).toBeUndefined();
      const changedMessage = /历史目录已变更|history directory changed/i;
      if (callback) {
        expect(responseSink.response).toMatchObject({ toast: { type: 'warning' } });
        expect(JSON.stringify(responseSink.response)).toMatch(changedMessage);
      } else {
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toMatch(changedMessage);
      }
      expect(await render(deps, true)).toEqual(['desktop-only']);
    });
    it('refuses the original confirm button even when a newer card lists the same id in another store', async () => {
      const { ds, deps } = setup(desktopHome);
      for (const home of [desktopHome, daemonHome]) {
        const day = join(home, 'sessions', '2026', '12', '29');
        writeFileSync(join(day, 'rollout-identical.jsonl'), [
          { type: 'session_meta', payload: { id: 'duplicate-id', cwd: day } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'shared native id' } },
        ].map(r => JSON.stringify(r)).join('\n') + '\n');
      }
      const oldButton = await confirmButton(deps, 'duplicate-id');
      Object.assign(getBot(APP_ID).config, { codexAdoptHistoryDir: daemonHome, cliConfigDir: daemonHome });
      const newButton = await confirmButton(deps, 'duplicate-id');
      await handleCardAction(oldButton, deps, APP_ID);
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      await handleCardAction(newButton, deps, APP_ID);
      expect(ds.session.workingDir).toBe(join(daemonHome, 'sessions', '2026', '12', '29'));
    });
    it('does not import a legacy direct lookup after the operator selects a new store', async () => {
      const { ds, deps } = setup(undefined, daemonHome);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { enrichAdoptLiveSessions } = await import('../src/services/adopt-live-enrich.js');
      vi.mocked(enrichAdoptLiveSessions).mockImplementationOnce(async sessions => {
        started.resolve(); await release.promise; return sessions;
      });
      const { handleCommand } = await import('../src/core/command-handler.js');
      const pending = handleCommand('/adopt', ROOT_ID, { messageId: 'om_test', rootId: ROOT_ID,
        senderId: 'ou_user', senderType: 'user', msgType: 'text', content: '/adopt daemon-only', createTime: '0' },
      { ...deps, getActiveCount: () => 1 }, APP_ID);
      await Promise.race([started.promise, pending.then(() => { throw new Error('Direct lookup skipped history discovery'); })]);
      getBot(APP_ID).config.codexAdoptHistoryDir = desktopHome;
      release.resolve();
      await pending;
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(forkWorker).not.toHaveBeenCalled();
    });
    it.each([false, true])('keeps the managed launch history when unset (callback=%s)', async callback => {
      expect(await render(setup().deps, callback)).toEqual(['desktop-only']);
    });
    it.each([false, true])('lists only the configured history (callback=%s)', async callback => {
      expect(await render(setup(overrideHome).deps, callback)).toEqual(['override-only']);
    });
    it('revalidates in the configured home before admitting the imported ID', async () => {
      const { ds, deps } = setup(desktopHome);
      await handleCardAction(await confirmButton(deps, 'desktop-only'), deps, APP_ID);
      expect(ds.session.cliSessionId).toBe('desktop-only');
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.anything());
    });
    it('refuses a history-only match when this topic has a different frozen launch home', async () => {
      const { ds, deps } = setup(desktopHome);
      Object.assign(ds.session, { agentFrozen: true, cliConfigDir: daemonHome });
      await handleCardAction(await confirmButton(deps, 'desktop-only'), deps, APP_ID);
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(ds.session.cliConfigDir).toBe(daemonHome);
      expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toMatch(/目录不一致|directories differ/i);
    });
    it('discards stale card history after clearing the override, even before cache expiry', async () => {
      const { deps } = setup(overrideHome);
      expect(await render(deps, false)).toEqual(['override-only']);
      delete getBot(APP_ID).config.codexAdoptHistoryDir;
      await handleCardAction({
        action: { value: { action: 'adopt_search', root_id: ROOT_ID }, input_value: '' },
        operator: { open_id: 'ou_user' }, context: { open_message_id: 'om_card_msg' },
      }, deps, APP_ID);
      const { getCachedAdoptCandidates } = await import('../src/services/adopt-picker.js');
      expect(getCachedAdoptCandidates(await cacheKey(deps), Date.now())?.resumable.map(r => r.cliSessionId)).toEqual(['desktop-only']);
    });
    it('keeps the source check for deferred admission without changing the launch configuration', async () => {
      const { ds, deps } = setup(desktopHome);
      vi.mocked(forkWorker).mockImplementationOnce((_ds, _prompt, _resume, opts) => {
        opts?.onAdmission?.('deferred');
        return true;
      });
      await handleCardAction(await confirmButton(deps, 'desktop-only'), deps, APP_ID);
      const source = ds.session.pendingSharedResumeImportPrevious?.selectedCodexHistoryHome;
      expect(source).toBe(realpathSync(desktopHome));
      const { canImportCodexAdoptHistory } = await import('../src/services/codex-adopt-history.js');
      const bot = getBot(APP_ID).config;
      expect(canImportCodexAdoptHistory(source!, bot, ds)).toBe(true);
      expect(canImportCodexAdoptHistory(source!, { ...bot, cliConfigDir: daemonHome }, ds)).toBe(false);
      expect(canImportCodexAdoptHistory(source!, { ...bot, readIsolation: true }, ds)).toBe(false);
      expect(ds.session.cliConfigDir).toBeUndefined();
    });
  });

  describe('adopt_confirm (resume)', () => {
    // 29 on-disk transcripts, newest first. The 9 newest belong to sessions
    // still running in panes, so the card lists hist-10 … hist-29.
    const HISTORY = Array.from({ length: 29 }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return { cliSessionId: `hist-${n}`, cwd: '/work/demo', title: `示例会话 ${n}`, lastActivityAt: 10_000 - i };
    });
    const LIVE = HISTORY.slice(0, 9).map((h, i) => ({
      source: 'herdr' as const,
      herdrSessionName: 'default',
      herdrTarget: `w1:p${i + 1}`,
      herdrPaneId: `w1:p${i + 1}`,
      cliId: 'claude-code' as const,
      cwd: '/work/demo',
      paneCols: 200,
      paneRows: 50,
      sessionId: h.cliSessionId,
    }));
    // In the card only because the live duplicates were skipped.
    const PICKED = 'hist-21';
    let list: ReturnType<typeof vi.fn>;
    const lastExclude = () => new Set((list.mock.calls.at(-1)![0] as { exclude?: ReadonlySet<string> }).exclude);

    beforeEach(() => {
      // Mirrors the real adapters: exclusion first, truncation second.
      list = vi.fn(async ({ limit, exclude }: { limit: number; exclude?: ReadonlySet<string> }) =>
        HISTORY.filter(h => !exclude?.has(h.cliSessionId)).slice(0, limit));
      resumeStore.list = list as any;
    });
    afterEach(() => {
      resumeStore.list = undefined;
      vi.useRealTimers();
    });

    /** The snapshot as the /adopt command caches it: live panes, plus history
     *  queried with their session ids excluded. */
    async function cacheSnapshot(sessions: Map<string, DaemonSession>, atMs: number) {
      const { discoverResumableSessionsForBot, ADOPT_RESUME_LIMIT } = await import('../src/core/command-handler.js');
      const { cacheAdoptCandidates } = await import('../src/services/adopt-picker.js');
      const candidates = {
        sessions: LIVE,
        resumable: await discoverResumableSessionsForBot(
          'claude-code', undefined, sessions, ADOPT_RESUME_LIMIT, new Set(LIVE.map(s => s.sessionId)),
        ),
        resumeLimit: ADOPT_RESUME_LIMIT,
      };
      cacheAdoptCandidates(ROOT_ID, candidates, atMs);
      return candidates;
    }

    function makeAdoptPickEvent(rootId: string, entryKey: string, operatorOpenId = 'ou_user') {
      return {
        action: { value: { action: 'adopt_pick', entry_key: entryKey, root_id: rootId, search: '', page: 0 } },
        operator: { open_id: operatorOpenId },
        context: { open_message_id: 'om_card_msg' },
      };
    }

    function setup() {
      const ds = makeDaemonSession();
      const sessions = new Map<string, DaemonSession>([[sessionKey(ROOT_ID, APP_ID), ds]]);
      return { ds, sessions, deps: makeDeps(sessions) };
    }

    const replies = (deps: CardHandlerDeps) =>
      vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');

    it('uses the exact source personal lane for adopt_confirm instead of the visible legacy sibling', async () => {
      const { lane, legacy, sessions, deps } = makeMixedPersonalLaneSessions();
      await cacheSnapshot(sessions, Date.now());
      const click = makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`);
      click.action.value.source_session_id = lane.session.sessionId;

      await handleCardAction(click, deps, APP_ID);
      await flush();

      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(forkWorker).toHaveBeenCalledWith(lane, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      expect(lane.session.cliSessionId).toBe(PICKED);
      expect(legacy.session.cliSessionId).toBeUndefined();
    });

    it('fails closed for an old adopt card when personal lanes share its visible root', async () => {
      const { lane, legacy, sessions, deps } = makeMixedPersonalLaneSessions();
      await cacheSnapshot(sessions, Date.now());

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      expect(forkWorker).not.toHaveBeenCalled();
      expect(lane.session.cliSessionId).toBeUndefined();
      expect(legacy.session.cliSessionId).toBeUndefined();
    });

    it('imports a history entry that is in the card only because live duplicates were skipped', async () => {
      const { ds, sessions, deps } = setup();
      const snapshot = await cacheSnapshot(sessions, Date.now());
      expect(snapshot.resumable.map(r => r.cliSessionId)).toEqual(HISTORY.slice(9).map(h => h.cliSessionId));
      list.mockClear();

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      // Confirm re-queries the store itself rather than trusting the snapshot.
      expect(list).toHaveBeenCalledTimes(1);
      for (const s of LIVE) expect(lastExclude().has(s.sessionId)).toBe(true);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      expect(ds.session.cliSessionId).toBe(PICKED);
      expect(replies(deps)).not.toContain('已不存在');
      expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
    });

    it('falls back to the pre-dedup query when the card snapshot has expired', async () => {
      const { ds, sessions, deps } = setup();
      await cacheSnapshot(sessions, Date.now() - 5 * 60 * 1000 - 1000);
      list.mockClear();

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      // Same exclude set as before the live dedup: store identities (none here)
      // plus the active sessions' own ids.
      expect(list).toHaveBeenCalledTimes(1);
      expect(lastExclude()).toEqual(new Set(['uuid-adopt-test']));
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(replies(deps)).toContain('已不存在');
    });

    it('adopt_pick renews the snapshot so a confirm right after it still uses the same snapshot', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = new Date('2026-01-01T00:00:00Z').getTime();
      vi.setSystemTime(t0);
      const { ds, sessions, deps } = setup();
      const snapshot = await cacheSnapshot(sessions, t0);
      list.mockClear();

      vi.setSystemTime(t0 + 299_000);
      await handleCardAction(makeAdoptPickEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      const { buildAdoptSelectCard } = await import('../src/im/lark/card-builder.js');
      expect(vi.mocked(buildAdoptSelectCard).mock.calls.at(-1)?.[3]).toBe(snapshot.resumable);

      // Past the original 5-minute TTL, but only 3 s after the pick.
      vi.setSystemTime(t0 + 302_000);
      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      // The pick was served from the snapshot; only confirm queried the store.
      expect(list).toHaveBeenCalledTimes(1);
      for (const s of LIVE) expect(lastExclude().has(s.sessionId)).toBe(true);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      expect(ds.session.cliSessionId).toBe(PICKED);
      expect(replies(deps)).not.toContain('已不存在');
    });

    it('uses the accepted admission callback for a single resume-success reply', async () => {
      const { ds, sessions, deps } = setup();
      await cacheSnapshot(sessions, Date.now());
      const target = HISTORY.find(h => h.cliSessionId === PICKED)!;
      vi.mocked(forkWorker).mockImplementationOnce((_ds, _prompt, _resume, opts) => {
        opts?.onAdmission?.('accepted');
        return true;
      });

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      const successReplies = vi.mocked(deps.sessionReply).mock.calls.filter(call =>
        typeof call[1] === 'string' && call[1].includes(target.title));
      expect(successReplies).toHaveLength(1);
      expect(ds.session.cliSessionId).toBe(PICKED);
    });

    it('reports not-found when the picked history entry left the store after the card was rendered', async () => {
      const { ds, sessions, deps } = setup();
      const snapshot = await cacheSnapshot(sessions, Date.now());
      expect(snapshot.resumable.map(r => r.cliSessionId)).toContain(PICKED);
      // The transcript is gone (or now claimed) by the time the user confirms.
      list.mockClear();
      list.mockImplementation(async ({ limit, exclude }: { limit: number; exclude?: ReadonlySet<string> }) =>
        HISTORY.filter(h => h.cliSessionId !== PICKED && !exclude?.has(h.cliSessionId)).slice(0, limit));

      await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${PICKED}`), deps, APP_ID);
      await flush();

      expect(list).toHaveBeenCalledTimes(1);
      for (const s of LIVE) expect(lastExclude().has(s.sessionId)).toBe(true);
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(replies(deps)).toContain('已不存在');
    });

    it('uses the frozen Codex home when rebuilding and confirming a history card', async () => {
      const { codexAdoptHomes } = await import('./helpers/codex-adopt-home.js');
      const { buildAdoptSelectCard } = await import('../src/im/lark/card-builder.js');
      const { bot, daemon, cleanup } = await codexAdoptHomes();
      const previous = vi.mocked(getBot).getMockImplementation();
      const current = getBot(APP_ID);
      vi.mocked(getBot).mockReturnValue({
        ...current, config: { ...current.config, cliId: 'codex', cliConfigDir: daemon.home },
      });
      try {
        resumeStore.list = undefined;
        const { ds, deps } = setup();
        const refresh = () => handleCardAction({
          action: { value: { action: 'adopt_page', page: 0, root_id: ROOT_ID, search: '' } },
          operator: { open_id: 'ou_user' },
          context: { open_message_id: 'om_card_msg' },
        }, deps, APP_ID);
        // A changed home on the same visible root must not reuse another
        // account's still-warm history snapshot.
        const ids = () => vi.mocked(buildAdoptSelectCard).mock.calls.at(-1)?.[3]?.map(row => row.cliSessionId);
        Object.assign(ds.session, { cliId: 'codex', agentFrozen: true, cliConfigDir: daemon.home });
        await refresh();
        expect(ids()).toEqual([daemon.id]);
        ds.session.cliConfigDir = bot.home;
        await refresh();
        expect(ids()).toEqual([bot.id]);
        await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${bot.id}`), deps, APP_ID);
        await flush();
        expect(ds.session.cliSessionId).toBe(bot.id);
        expect(ds.workingDir).toBe(bot.home);
      } finally {
        if (previous) vi.mocked(getBot).mockImplementation(previous);
        else vi.mocked(getBot).mockReset();
        cleanup();
      }
    });

    it('forwards per-bot ATOMCODE_HOME env on atomcode adopt_confirm and cache-miss adopt_page re-query (honoring cliLaunchSnapshot skipBotSet)', async () => {
      const prevGetBot = vi.mocked(getBot).getMockImplementation();
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId: 'atomcode',
          env: { ATOMCODE_HOME: '/tmp/atomcode-card-confirm-home' },
        },
        resolvedAllowedUsers: [],
        resolvedBlockedUsers: [],
        botOpenId: 'ou_bot',
      } as any);
      try {
        const targetId = 'acp-768dcd96-0438-470a-a4f8-557d90bf450b';
        const observedHomes: Array<string | undefined> = [];
        const observedTargets: Array<string | undefined> = [];
        resumeStore.list = vi.fn(async (opts: { limit: number; exclude?: ReadonlySet<string>; env?: NodeJS.ProcessEnv; targetId?: string }) => {
          observedHomes.push(opts.env?.ATOMCODE_HOME);
          observedTargets.push(opts.targetId);
          return [{ cliSessionId: targetId, cwd: '/work/demo', title: 'AtomCode External', lastActivityAt: 12345 }];
        }) as any;
        const { ds, deps } = setup();

        // Cache-miss adopt_page re-collection must pass per-bot ATOMCODE_HOME without targetId
        await handleCardAction({
          action: { value: { action: 'adopt_page', page: 0, root_id: ROOT_ID, search: '' } },
          operator: { open_id: 'ou_user' },
          context: { open_message_id: 'om_card_msg' },
        }, deps, APP_ID);
        expect(observedHomes.at(-1)).toBe('/tmp/atomcode-card-confirm-home');
        expect(observedTargets.at(-1)).toBeUndefined();

        // adopt_confirm re-query must pass per-bot ATOMCODE_HOME AND exact targetId (skipping full scan)
        await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${targetId}`), deps, APP_ID);
        await flush();
        expect(observedHomes.at(-1)).toBe('/tmp/atomcode-card-confirm-home');
        expect(observedTargets.at(-1)).toBe(targetId);
        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
          onAdmission: expect.any(Function),
        }));
        expect(ds.session.cliSessionId).toBe(targetId);

        // With /cli cliLaunchSnapshot on the topic, adopt_confirm honors skipBotSet (does not leak bot.env ATOMCODE_HOME)
        const { ds: dsSnap, deps: depsSnap } = setup();
        dsSnap.session.cliLaunchSnapshot = { cliId: 'atomcode', state: 'pending' } as any;
        await handleCardAction(makeAdoptSelectEvent(ROOT_ID, `resume:${targetId}`), depsSnap, APP_ID);
        await flush();
        expect(observedHomes.at(-1)).not.toBe('/tmp/atomcode-card-confirm-home');
        expect(observedTargets.at(-1)).toBe(targetId);
      } finally {
        if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot);
        else vi.mocked(getBot).mockReset();
      }
    });
  });

  describe('codex-app thread select', () => {
    it.each(['before click', 'during lookup', 'waiting for the mutation gate'])('rejects a named picker after a newer Codex App adoption (%s)', async timing => {
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'codex-app' },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const ds = makeDaemonSession();
      const sessions = new Map([[sessionKey(ROOT_ID, APP_ID), ds]]);
      const deps = makeDeps(sessions);
      const query = { project: 'demo', cwd: '/demo/workspace', title: 'search' };
      const old = { threadId: 'old-thread', name: 'Search results', cwd: query.cwd, preview: '' };
      const pickerId = rememberNamedPicker(ds.session, 'ou_user', query, [old]);
      const event = makeCodexAppThreadSelectEvent(ROOT_ID, JSON.stringify({ threadId: old.threadId }));
      Object.assign(event.action.value, { picker_id: pickerId });

      const { startCodexAppThreadSession } = await import('../src/core/command-handler.js');
      const adoptNewer = () => startCodexAppThreadSession(
        { ...old, threadId: 'newer-thread' }, ds, { ...deps, getActiveCount: () => 0 }, APP_ID,
      );
      if (timing === 'before click') await adoptNewer();
      vi.mocked(listCodexAppThreads).mockImplementation(async () => {
        if (timing === 'during lookup') await adoptNewer();
        return [old];
      });

      if (timing === 'waiting for the mutation gate') {
        const gate = await import('../src/core/bot-turn-mutation-gate.js');
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let entered!: () => void;
        const ready = new Promise<void>(resolve => { entered = resolve; });
        const peer = gate.withBotTurnMutation(APP_ID, async () => {
          entered();
          await held;
          await adoptNewer();
        });
        await ready;

        // Observe the real gate so the peer switches only after the card's post-list check.
        const queued = vi.spyOn(gate, 'withBotTurnMutation');
        const click = handleCardAction(event, deps, APP_ID);
        try {
          await vi.waitFor(() => expect(queued).toHaveBeenCalledWith(APP_ID, expect.any(Function)));
          expect(listCodexAppThreads).toHaveBeenCalledTimes(1);
        } finally {
          queued.mockRestore();
          release();
          await Promise.all([peer, click]);
        }
      } else {
        await handleCardAction(event, deps, APP_ID);
      }
      await flush();
      expect(ds.session.cliSessionId).toBe('newer-thread');
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
      if (timing === 'before click') expect(listCodexAppThreads).not.toHaveBeenCalled();
    });

    it.each(['valid', 'moved', 'renamed', 'wrong operator'])('revalidates a named candidate (%s)', async state => {
      const endpoint = 'unix:///tmp/test-app-server.sock';
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'codex', existingAppServer: { endpoint } },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const ds = makeDaemonSession();
      const deps = makeDeps(new Map([[sessionKey(ROOT_ID, APP_ID), ds]]));
      const query = { project: 'demo', cwd: '/demo/workspace', title: '搜索' };
      const row = { threadId: 'session-2', name: '搜索 (2)', cwd: query.cwd, preview: '' };
      const pickerId = rememberNamedPicker(ds.session, 'ou_user', query, [row]);
      const event = makeCodexAppThreadSelectEvent(ROOT_ID, JSON.stringify({ threadId: row.threadId }),
        state === 'wrong operator' ? 'ou_other' : 'ou_user');
      Object.assign(event.action.value, { picker_id: pickerId });
      if (state !== 'wrong operator') {
        vi.mocked(listCodexAppThreads).mockResolvedValueOnce([{
          ...row, cwd: state === 'moved' ? '/other/workspace' : row.cwd, name: state === 'renamed' ? 'different' : row.name,
        }]);
      }
      await handleCardAction(event, deps, APP_ID);
      await flush();
      if (state === 'valid') {
        expect(listCodexAppThreads).toHaveBeenCalledWith(expect.objectContaining({ projectCwd: query.cwd }));
        expect(ds.session.cliSessionId).toBe(row.threadId);
        expect(ds.session.existingAppServerEndpoint).toBe(endpoint);
        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, { lifecycleEmptyStart: true });
      } else {
        expect(forkWorker).not.toHaveBeenCalled();
        expect(sessionStore.updateSession).not.toHaveBeenCalled();
      }
    });

    it('uses the exact source personal lane for a Codex App thread selection', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'codex-app', cliPathOverride: '/opt/codex',
        },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([{
        threadId: 'thread-cross-lane', name: 'Cross lane thread', preview: 'preview',
        cwd: '/repo/codex-app', updatedAtMs: 1780000000000,
      }]);
      const { lane, legacy, deps } = makeMixedPersonalLaneSessions();
      const click = makeCodexAppThreadSelectEvent(ROOT_ID, JSON.stringify({ threadId: 'thread-cross-lane' }));
      click.action.value.source_session_id = lane.session.sessionId;

      await handleCardAction(click, deps, APP_ID);
      await flush();

      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(forkWorker).toHaveBeenCalledWith(lane, '', true, { lifecycleEmptyStart: true });
      expect(lane.session.cliSessionId).toBe('thread-cross-lane');
      expect(legacy.session.cliSessionId).toBeUndefined();
    });

    it('should resume selected Codex App thread without adopt metadata', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId: 'codex-app',
          cliPathOverride: '/opt/codex',
        },
        resolvedAllowedUsers: [],
        resolvedBlockedUsers: [],
        botOpenId: 'ou_bot',
      } as any);
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: 'thread-1',
          name: 'Existing Codex App thread',
          preview: 'preview',
          cwd: '/repo/codex-app',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession();
      const sessions = new Map<string, DaemonSession>();
      sessions.set(sessionKey(ROOT_ID, APP_ID), ds);
      const deps = makeDeps(sessions);

      const selectedValue = JSON.stringify({ threadId: 'thread-1' });
      await handleCardAction(makeCodexAppThreadSelectEvent(ROOT_ID, selectedValue), deps, APP_ID);
      await flush();

      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.workingDir).toBe('/repo/codex-app');
      expect(ds.session.cliSessionId).toBe('thread-1');
      expect(ds.session.cliId).toBe('codex-app');
      expect(ds.session.adoptedFrom).toBeUndefined();
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, { lifecycleEmptyStart: true });
      expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
    });

    it('refuses a Codex App thread takeover while the session is still on the pendingRepo gate', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId: 'codex-app',
          cliPathOverride: '/opt/codex',
        },
        resolvedAllowedUsers: [],
        resolvedBlockedUsers: [],
        botOpenId: 'ou_bot',
      } as any);
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: 'thread-1',
          name: 'Existing Codex App thread',
          preview: 'preview',
          cwd: '/repo/codex-app',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: 'buffered' });
      const sessions = new Map<string, DaemonSession>();
      sessions.set(sessionKey(ROOT_ID, APP_ID), ds);
      const deps = makeDeps(sessions);

      await handleCardAction(makeCodexAppThreadSelectEvent(ROOT_ID, JSON.stringify({ threadId: 'thread-1' })), deps, APP_ID);
      await flush();

      // Refused: no takeover, pending gate untouched.
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.pendingRepo).toBe(true);
      expect(ds.session.cliSessionId).not.toBe('thread-1');
    });

    it('returns a localized error toast when zero-injection is unsupported on the Codex App transport', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId: 'codex-app',
          promptInjection: 'none',
          cliPathOverride: '/opt/codex',
        },
        resolvedAllowedUsers: [],
        resolvedBlockedUsers: [],
        botOpenId: 'ou_bot',
      } as any);
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: 'thread-1',
          name: 'Existing Codex App thread',
          preview: 'preview',
          cwd: '/repo/codex-app',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession();
      (ds.session as any).promptInjection = 'none';
      const sessions = new Map<string, DaemonSession>();
      sessions.set(sessionKey(ROOT_ID, APP_ID), ds);
      const deps = makeDeps(sessions);

      const result = await handleCardAction(
        makeCodexAppThreadSelectEvent(ROOT_ID, JSON.stringify({ threadId: 'thread-1' })),
        deps,
        APP_ID,
      );

      expect(result).toEqual({ toast: { type: 'error', content: expect.stringContaining('零提示词注入') } });
      expect((result as { toast: { content: string } }).toast.content).not.toContain('Adopt rejected');
      // Rejected before any switch/persist/fork and before deleting the picker card.
      expect(forkWorker).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(deleteMessage).not.toHaveBeenCalled();
      expect(ds.session.cliSessionId).toBeUndefined();
    });
  });

  describe('antigravity shared conversation select', () => {
    it('uses the exact source personal lane for a shared conversation selection', async () => {
      const home = mkdtempSync(join(tmpdir(), 'agy-shared-lane-card-'));
      const discoveryDir = join(home, '.gemini', 'antigravity-cli', 'daemon');
      mkdirSync(discoveryDir, { recursive: true });
      writeFileSync(join(discoveryDir, 'cli-server.json'), JSON.stringify({
        schemaVersion: 1, protocolVersion: 1, pid: process.pid, port: 13733,
        csrfToken: 'card-lane-token', mode: 'local', version: '1.6.1',
      }), { mode: 0o600 });
      __setLoopbackTransportForTests(async () => new Response(JSON.stringify({
        conversation: { id: 'conv-cross-lane', annotations: { title: 'Cross lane target' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'antigravity',
          existingAppServer: { serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json' },
          env: { HOME: home },
        },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const { lane, legacy, deps } = makeMixedPersonalLaneSessions();
      const click = makeAntigravitySharedSelectEvent(ROOT_ID, JSON.stringify({ conversationId: 'conv-cross-lane' }));
      click.action.value.source_session_id = lane.session.sessionId;
      try {
        await handleCardAction(click, deps, APP_ID);

        expect(forkWorker).toHaveBeenCalledTimes(1);
        expect(forkWorker).toHaveBeenCalledWith(lane, '', true, { lifecycleEmptyStart: true, onAdmission: expect.any(Function) });
        expect(lane.session.cliSessionId).toBe('conv-cross-lane');
        expect(legacy.session.cliSessionId).toBeUndefined();
      } finally {
        __setLoopbackTransportForTests(undefined);
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('resolves the selected conversation and carries the frozen HOME through a real card click', async () => {
      const home = mkdtempSync(join(tmpdir(), 'agy-shared-card-'));
      const discoveryDir = join(home, '.gemini', 'antigravity-cli', 'daemon');
      mkdirSync(discoveryDir, { recursive: true });
      writeFileSync(join(discoveryDir, 'cli-server.json'), JSON.stringify({
        schemaVersion: 1, protocolVersion: 1, pid: process.pid, port: 13733,
        csrfToken: 'card-test-token', mode: 'local', version: '1.6.1',
      }), { mode: 0o600 });
      __setLoopbackTransportForTests(async () => new Response(JSON.stringify({
        conversation: { id: 'conv-card', annotations: { title: 'Card shared target' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'antigravity',
          existingAppServer: { serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json' },
          env: { HOME: home },
        },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const ds = makeDaemonSession();
      const sessions = new Map([[sessionKey(ROOT_ID, APP_ID), ds]]);
      const deps = makeDeps(sessions);
      try {
        await handleCardAction(
          makeAntigravitySharedSelectEvent(ROOT_ID, JSON.stringify({ conversationId: 'conv-card' })),
          deps,
          APP_ID,
        );
        expect(ds.session.cliSessionId).toBe('conv-card');
        expect(ds.session.sharedServer).toEqual({
          transport: 'agy-connect', serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home,
        });
        expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session, {
          antigravitySharedBindingTransition: {
            expectedSharedServer: undefined,
            expectedCliSessionId: undefined,
            expectedLastTurn: undefined,
            expectedLastHumanMessageAt: undefined,
          },
        });
        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, { lifecycleEmptyStart: true, onAdmission: expect.any(Function) });
        expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card_msg');
        expect(vi.mocked(deps.sessionReply).mock.calls.some(([, content]) => String(content).includes('Card shared target'))).toBe(true);
      } finally {
        __setLoopbackTransportForTests(undefined);
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('rejects a non-operator before discovery, RPC, persistence, or fork', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'antigravity',
          existingAppServer: { serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json' },
          allowedUsers: ['ou_someone_else'],
        },
        resolvedAllowedUsers: ['ou_someone_else'], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const ds = makeDaemonSession();
      const sessions = new Map([[sessionKey(ROOT_ID, APP_ID), ds]]);
      const deps = makeDeps(sessions);
      const result = await handleCardAction(
        makeAntigravitySharedSelectEvent(ROOT_ID, JSON.stringify({ conversationId: 'conv-card' })),
        deps,
        APP_ID,
      );
      expect(result?.toast?.type).toBe('error');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(ds.session.sharedServer).toBeUndefined();
    });
  });

  // ── blocker #3: startAdoptSession fail-closes at the ENTRY for sandbox bots ──
  // Both real host-process adopt entries (/adopt <pane> and the adopt_select
  // card) route through startAdoptSession, so guarding it covers both. The
  // guard fires FIRST — before target validation or any state mutation — so
  // `adoptedFrom` is never persisted and "adopted" is never replied.
  describe('startAdoptSession sandbox guard (entry point)', () => {
    const target = {
      source: 'tmux' as const,
      tmuxTarget: '0:1.0',
      cliPid: 4242,
      sessionId: 'host-cli',
      cliId: 'claude-code' as const,
      cwd: '/repo',
      paneCols: 80,
      paneRows: 24,
    };

    it('sandbox:true bot → replies the sandbox-blocked notice, never persists adoptedFrom', async () => {
      vi.mocked(getBot).mockReturnValue({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: true },
        resolvedAllowedUsers: [], resolvedBlockedUsers: [], botOpenId: 'ou_bot',
      } as any);
      const { startAdoptSession } = await import('../src/core/command-handler.js');
      const ds = makeDaemonSession();
      const deps = makeDeps(new Map());

      await startAdoptSession(target, ds, deps as any, APP_ID);

      // guard fired before validation/mutation
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.session.adoptedFrom).toBeUndefined();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      const replies = (deps.sessionReply as any).mock.calls.map((c: any[]) => c[1]).join('\n');
      expect(replies).toContain('文件沙盒'); // the sandbox_blocked notice
      expect(replies).not.toContain('已接入'); // never the success message
    });

    it('readIsolation / global BOTMUX_SANDBOX / session frozen decision all block via the shared predicate (union)', async () => {
      const { adoptSandboxBlocked } = await import('../src/core/worker-pool.js');
      expect(adoptSandboxBlocked({ readIsolation: true })).toBe(true);
      expect(adoptSandboxBlocked({ sandbox: true })).toBe(true);
      expect(adoptSandboxBlocked({})).toBe(false);
      // session's FROZEN decision blocks even when the live bot flag is OFF
      // (forkWorker treats the frozen decision as authoritative).
      expect(adoptSandboxBlocked({ sandbox: false }, { sandbox: true })).toBe(true);
      expect(adoptSandboxBlocked({}, { sandbox: false })).toBe(false);
      vi.stubEnv('BOTMUX_SANDBOX', '1');
      expect(adoptSandboxBlocked({})).toBe(true);
      vi.unstubAllEnvs();
    });

    it.each(['oncall', 'scratch'])('global BOTMUX_SANDBOX=%s blocks adopt like =1', async raw => {
      const { adoptSandboxBlocked } = await import('../src/core/worker-pool.js');
      vi.stubEnv('BOTMUX_SANDBOX', raw);
      try {
        expect(adoptSandboxBlocked({}, {})).toBe(true);
      } finally { vi.unstubAllEnvs(); }
    });
  });
});
