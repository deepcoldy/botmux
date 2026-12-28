/**
 * fork-session.test.ts
 *
 * Tests for `forkSession()` + `isForkCapableSession()` in worker-pool.
 *
 * forkSession is the NON-destructive sibling of transferSession: it mints a
 * SECOND, independent botmux session (a fresh sessionId) that inherits the
 * source's context via the CLI-native fork primitive, and leaves the source
 * completely untouched. The most load-bearing behavior these tests lock is that
 * the child inherits the source's FROZEN LAUNCH POSTURE — sandbox decision,
 * effort override, and bot identity (larkAppId) — because the child is a
 * brand-new row (not a reused ds.session like transferSession), and a missing
 * field silently re-derives to the wrong value:
 *   • missing sandbox → forkWorker's resume=true path writes sandbox=false →
 *     a fork of a sandboxed session runs UNSANDBOXED (credential-seal escape);
 *   • missing effort → sessionAgentConfig re-freezes from the live bot
 *     config, dropping per-session overrides;
 *   • the model is not FROZEN — it resolves from the live bot config on every
 *     spawn — but the record of what the source last launched with travels so a
 *     CLI-mismatched fork does not cold-spawn on the CLI default; an EXPLICIT
 *     per-trigger override travels too, on the runtime (in-memory) session only;
 *   • missing larkAppId → restoreActiveSessions misattributes the fork to the
 *     first bot in the roster.
 *
 * The real forkWorker spawns a child process; we inject a spy via opts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAntigravityTransport } from '../src/services/antigravity-transport.js';

vi.mock('../src/services/session-store.js', () => {
  let counter = 0;
  return {
    registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
    cleanupSessionBridgeSendMarkers: vi.fn(),
    cleanupSessionBridgeSendMarkersNow: vi.fn(),
    // createSession mints a minimal fresh row exactly like the real store:
    // a new id + the passed anchors, EVERYTHING else undefined. That "empty
    // by construction" shape is precisely what makes the field-inheritance
    // assertions meaningful — the child only carries what forkSession copies.
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: string, scope?: string) => ({
      sessionId: `child-sess-${++counter}`,
      chatId,
      rootMessageId,
      title,
      chatType,
      scope,
      status: 'active',
      createdAt: new Date().toISOString(),
    })),
    updateSession: vi.fn(),
    updateSessionPid: vi.fn(),
    getSession: vi.fn(),
    getOwnedSession: vi.fn(),
    listSessions: vi.fn(() => []),
    closeSession: vi.fn(),
  };
});

// isForkCapableSession reaches config.codexRpcInputDefault, which reads
// readGlobalConfig().dashboard?.codexRpcInput. Mock the global-config source
// (NOT the whole config module — config.daemon.* is read at module load and a
// stubbed config would break import) so the "codex terminal is forkable" cases
// assert against a KNOWN global-off state rather than the dev machine's real
// ~/.botmux/config.json (test-hygiene: avoids environment-dependent drift).
const rawGlobalSessionEnv = vi.hoisted(() => vi.fn(() => undefined));
vi.mock('../src/global-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/global-config.js')>();
  return {
    ...actual,
    readGlobalConfig: vi.fn(() => ({})),
    // Controlled global session-env layer (default: none, matching the fenced
    // empty config) so the live-composed-transport test can inject ACP.
    readRawGlobalSessionEnv: rawGlobalSessionEnv,
  };
});
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotBrand: vi.fn(() => 'feishu'),
}));

const sessionGroups = vi.hoisted(() => ({ groups: new Set<string>(), touch: vi.fn() }));
vi.mock('../src/services/session-groups-store.js', () => ({
  isSessionGroup: (chatId: string) => sessionGroups.groups.has(chatId),
  touchSessionGroup: (...args: unknown[]) => sessionGroups.touch(...args),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

const forkWorkerSpy = vi.fn();
// The shared-source read in forkFromSource is driven through this client. Tests
// override requestImpl to exercise the in-progress / unavailable branches; the
// default mirrors a settled last turn so the happy-path fork assertions stay.
const sharedForkMock = vi.hoisted(() => ({
  requestImpl: undefined as ((method: string, params: any) => any) | undefined,
  ctorThrow: undefined as Error | undefined,
}));
vi.mock('../src/core/shared-thread-opening.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/shared-thread-opening.js')>();
  return {
    ...actual,
    openSharedThread: vi.fn(),
    SharedThreadClient: class {
      constructor() {
        if (sharedForkMock.ctorThrow) throw sharedForkMock.ctorThrow;
      }
      async initialize() {}
      async request(method: string, params: any) {
        if (sharedForkMock.requestImpl) return sharedForkMock.requestImpl(method, params);
        return { data: [{ id: 'settled-turn', status: 'completed' }] };
      }
      close() {}
    },
  };
});

import {
  forkSession,
  forkClosedSession,
  withActiveSessionKeyLock,
  isForkCapableSession,
  forkCapabilityError,
  forkWorker,
  setActiveSessionsRegistry,
  turnStartingCardStatus,
  __testOnly_sessionAgentConfig as sessionAgentConfig,
} from '../src/core/worker-pool.js';
import { getBot } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { sessionKey } from '../src/core/types.js';
import { resolveSessionGroupSettings } from '../src/core/session-model.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

/** A realistic, forkable SOURCE session: thread-scope claude-code, idle, with a
 *  CLI-native id (so there's a transcript node to fork from). Overrides let each
 *  test tweak the frozen posture (sandbox/model/…) being asserted. */
function makeSourceDs(sessionOverrides: Partial<Session> = {}, dsOverrides: Partial<DaemonSession> = {}): DaemonSession {
  const session: Session = {
    sessionId: 'src-sess-1',
    chatId: 'oc_source',
    rootMessageId: 'om_source_root',
    title: 'ship the feature',
    status: 'active',
    createdAt: new Date().toISOString(),
    scope: 'thread',
    chatType: 'group',
    larkAppId: 'cli_app_test',
    ownerOpenId: 'ou_owner',
    workingDir: '/tmp/project',
    cliId: 'claude-code',
    cliSessionId: 'cli-native-src-abc',   // required: something to fork from
    agentFrozen: true,
    ...sessionOverrides,
  };
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'cli_app_test',
    chatId: 'oc_source',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: '/tmp/project',
    ownerOpenId: 'ou_owner',
    lastScreenStatus: 'idle',
    ...dsOverrides,
  } as DaemonSession;
}

const callFork = (
  ds: DaemonSession,
  targetChatId = 'oc_child',
  targetRootMessageId = 'oc_child',
  targetChatType: 'group' | 'p2p' = 'group',
  targetScope: 'thread' | 'chat' = 'chat',
) => forkSession(ds.session.sessionId, targetChatId, targetRootMessageId, targetChatType, targetScope, {
  forkWorkerImpl: forkWorkerSpy as any,
});

// Fork capability resolves BOTMUX_SANDBOX with env-first precedence, so pin
// it to "no force" for EVERY test: a scratch-forced host must not make a
// positive forkable case fail when run alone, and the stub is restored after
// each test instead of leaking into later describes.
beforeEach(() => {
  vi.stubEnv('BOTMUX_SANDBOX', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isForkCapableSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
  });

  it('accepts native fork-capable CLIs on a local terminal', () => {
    for (const cliId of ['claude-code', 'seed', 'relay', 'codex', 'traex', 'grok', 'antigravity', 'qodercli', 'onlyloops'] as const) {
      const ds = makeSourceDs({ cliId });
      expect(isForkCapableSession(ds)).toBe(true);
    }
  });

  it('allows server-side fork only for botmux-owned shared Codex threads, not adopted ones', () => {
    const endpoint = 'unix:///tmp/server.sock';
    expect(isForkCapableSession(makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: endpoint }))).toBe(true);
    // A Codex App /adopt attached to the same kind of endpoint keeps the
    // adopt identity boundary: it must stay on the typed refusal path.
    expect(isForkCapableSession(makeSourceDs({
      cliId: 'codex', existingAppServerEndpoint: endpoint,
      adoptedFrom: { source: 'codex-app', threadId: 'adopted-thread' } as any,
    }))).toBe(false);
    expect(isForkCapableSession(makeSourceDs(
      { cliId: 'codex', existingAppServerEndpoint: endpoint },
      { initConfig: { adoptMode: true } as any },
    ))).toBe(false);
    expect(isForkCapableSession(makeSourceDs(
      { cliId: 'codex', existingAppServerEndpoint: endpoint },
      { adoptedFrom: { source: 'tmux', tmuxTarget: '0:1.0' } as any },
    ))).toBe(false);
    // The real Codex App adopt exit (startCodexAppThreadSession) clears both
    // adoptedFrom markers and never sets initConfig.adoptMode; its durable
    // provenance is projectImportSource='adopt'. The gate must still refuse it.
    expect(isForkCapableSession(makeSourceDs({
      cliId: 'codex', existingAppServerEndpoint: endpoint,
      projectImportSource: 'adopt',
    }))).toBe(false);
  });

  it('refuses Antigravity on a remote backend without a local native terminal', () => {
    expect(isForkCapableSession(makeSourceDs({ cliId: 'antigravity', backendType: 'remote-runner' }))).toBe(false);
  });

  it('refuses Antigravity in the scratch sandbox, whose fork receipt the worker cannot read', () => {
    expect(isForkCapableSession(makeSourceDs({ cliId: 'antigravity', sandbox: 'scratch' }))).toBe(false);
    vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
    try {
      expect(isForkCapableSession(makeSourceDs({ cliId: 'antigravity', sandbox: false }))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('forkCapabilityError: scratch refusal gets its own code; remote and unknown CLIs stay generic', () => {
    expect(forkCapabilityError(makeSourceDs({ cliId: 'antigravity', sandbox: 'scratch' }))).toBe('fork_scratch_unsupported');
    expect(forkCapabilityError(makeSourceDs({ cliId: 'qodercli', sandbox: 'scratch' }))).toBe('fork_scratch_unsupported');
    expect(forkCapabilityError(makeSourceDs({ cliId: 'antigravity', sandbox: true }))).toBeUndefined();
    // Remote backend bypasses the sandbox, so the generic refusal applies.
    expect(forkCapabilityError(makeSourceDs({ cliId: 'antigravity', sandbox: 'scratch', backendType: 'remote-runner' })))
      .toBe('fork_unsupported_backend');
    expect(forkCapabilityError(makeSourceDs({ cliId: 'aiden', sandbox: 'scratch' }))).toBe('fork_unsupported_backend');
  });

  it('keeps Antigravity forkable under the oncall sandbox and other CLIs under scratch', () => {
    expect(isForkCapableSession(makeSourceDs({ cliId: 'antigravity', sandbox: true }))).toBe(true);
    expect(isForkCapableSession(makeSourceDs({ cliId: 'claude-code', sandbox: 'scratch' }))).toBe(true);
  });

  it('refuses Qoder in the scratch COW sandbox (fork child overlay cannot see source transcript)', () => {
    expect(isForkCapableSession(makeSourceDs({ cliId: 'qodercli', sandbox: 'scratch' }))).toBe(false);
    // The oncall policy sandbox bind-mounts the Qoder config/auth directory, so
    // the source JSONL stays visible to the fork child.
    expect(isForkCapableSession(makeSourceDs({ cliId: 'qodercli', sandbox: true }))).toBe(true);
    // A machine-wide BOTMUX_SANDBOX=scratch force applies to the fork child too.
    vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
    try {
      expect(isForkCapableSession(makeSourceDs({ cliId: 'qodercli', sandbox: false }))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses OnlyLoops in the scratch COW sandbox (fork child overlay cannot see source session dir)', () => {
    expect(isForkCapableSession(makeSourceDs({ cliId: 'onlyloops', sandbox: 'scratch' }))).toBe(false);
    expect(isForkCapableSession(makeSourceDs({ cliId: 'onlyloops', sandbox: true }))).toBe(true);
    vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
    try {
      expect(isForkCapableSession(makeSourceDs({ cliId: 'onlyloops', sandbox: false }))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses aiden because its adapter has no native fork contract', () => {
    const ds = makeSourceDs({ cliId: 'aiden' });
    expect(isForkCapableSession(ds)).toBe(false);
  });

  it('allows local Codex App but never forks an unconfirmed child', () => {
    const ds = makeSourceDs({ cliId: 'codex-app' });
    expect(isForkCapableSession(ds)).toBe(true);
    ds.session.pendingForkSession = true;
    expect(isForkCapableSession(ds)).toBe(false);
  });

  it('refuses a codex session running under Hybrid RPC input', () => {
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'codex', larkAppId: 'cli_app_test', codexRpcInput: true },
      botName: 'TestBot',
    } as any);
    const ds = makeSourceDs({ cliId: 'codex' });
    expect(isForkCapableSession(ds)).toBe(false);
  });

  it('refuses a traex session running under Hybrid RPC input', () => {
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'traex', larkAppId: 'cli_app_test', codexRpcInput: true },
      botName: 'TestBot',
    } as any);
    const ds = makeSourceDs({ cliId: 'traex' });
    expect(isForkCapableSession(ds)).toBe(false);
  });

  it('refuses a codex pane SPAWNED under RPC even after the live toggle was turned off (dynamic gate)', () => {
    // Live config now says terminal (codexRpcInput false, global default false),
    // but the pane was spawned with RPC=true and does NOT hot-swap its argv — its
    // thread still lives in the app-server with no forkable rollout. The frozen
    // spawn-time flag on ds.initConfig must keep it refused.
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'codex', larkAppId: 'cli_app_test', codexRpcInput: false },
      botName: 'TestBot',
    } as any);
    const ds = makeSourceDs({ cliId: 'codex' }, {
      initConfig: { type: 'init', codexRpcInput: true } as any,
    });
    expect(isForkCapableSession(ds)).toBe(false);
  });

  it('refuses Antigravity ACP transport at the gate (live or frozen env); terminal stays forkable', () => {
    const mockEnv = (env?: Record<string, string>) => vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'antigravity', larkAppId: 'cli_app_test', env },
      botName: 'TestBot',
    } as any);
    mockEnv({ AGY_BOTMUX_TRANSPORT: 'acp' });
    const ds = makeSourceDs({ cliId: 'antigravity' });
    expect(isForkCapableSession(ds)).toBe(false);
    expect(forkCapabilityError(ds)).toBe('fork_unsupported_backend');
    // Spawn-time env still ACP after the live config flipped back to terminal.
    mockEnv({ AGY_BOTMUX_TRANSPORT: 'terminal' });
    const frozen = makeSourceDs({ cliId: 'antigravity' }, {
      initConfig: { type: 'init', env: { AGY_BOTMUX_TRANSPORT: 'acp' } } as any,
    });
    expect(isForkCapableSession(frozen)).toBe(false);
    expect(isForkCapableSession(ds)).toBe(true);
    mockEnv(undefined);
    expect(isForkCapableSession(makeSourceDs({ cliId: 'antigravity' }))).toBe(true);
  });

  it('does not refuse a terminal Antigravity /cli snapshot whose bot env sets ACP (bot set is skipped at spawn)', () => {
    // A bot-level AGY_BOTMUX_TRANSPORT=acp targets the bot's default CLI. A
    // /cli-selected (or instance-bound) session skips the bot env SET at spawn,
    // so its frozen/live transport is terminal and its fork child inherits the
    // same snapshot and skips the set too. Reading raw botCfg.env would wrongly
    // refuse this forkable terminal session.
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'antigravity', larkAppId: 'cli_app_test', env: { AGY_BOTMUX_TRANSPORT: 'acp' } },
      botName: 'TestBot',
    } as any);
    const snapshot = makeSourceDs(
      { cliId: 'antigravity', cliLaunchSnapshot: { version: 1, state: 'resolved', cliId: 'antigravity' } as any },
      { initConfig: { type: 'init', env: {} } as any },
    );
    expect(isForkCapableSession(snapshot)).toBe(true);
    expect(forkCapabilityError(snapshot)).toBeUndefined();
    // The same skip rule applies to native-instance-bound sessions.
    const instanceBound = makeSourceDs(
      { cliId: 'antigravity', cliInstanceBinding: { instanceId: 'inst-1' } as any },
      { initConfig: { type: 'init', env: {} } as any },
    );
    expect(isForkCapableSession(instanceBound)).toBe(true);
  });

  it('refuses Antigravity when the LIVE COMPOSED env (global sessionEnv layer) resolves to ACP', () => {
    // The spawn composes global + bot env via resolveSessionEnvForSession, not
    // raw botCfg.env. A global sessionEnv ACP opt-in must reach the gate even
    // when the bot has no AGY key and the frozen env is terminal.
    vi.mocked(getBot).mockReturnValue({
      // Bot does not set the key; the global sessionEnv layer supplies ACP.
      config: { cliId: 'antigravity', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
    rawGlobalSessionEnv.mockReturnValue({ set: { AGY_BOTMUX_TRANSPORT: 'acp' } });
    try {
      const ds = makeSourceDs(
        { cliId: 'antigravity' },
        { initConfig: { type: 'init', env: { AGY_BOTMUX_TRANSPORT: 'terminal' } } as any },
      );
      expect(isForkCapableSession(ds)).toBe(false);
      expect(forkCapabilityError(ds)).toBe('fork_unsupported_backend');
    } finally {
      rawGlobalSessionEnv.mockReturnValue(undefined);
    }
  });

  it('reads the durable ACP transport marker for restored/closed sources without frozen initConfig', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pr5801-marker-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    try {
      const acpId = 'restored-acp-session';
      verifyAntigravityTransport({
        dataDir, sessionId: acpId, transport: 'acp', reattach: false,
      });
      // Restored runtime literal / forkClosedSession synthesis carry no initConfig.
      const restoredAcp = makeSourceDs(
        { cliId: 'antigravity', sessionId: acpId, status: 'closed' as any },
        {},
      );
      vi.mocked(getBot).mockReturnValue({
        config: { cliId: 'antigravity', larkAppId: 'cli_app_test' },
        botName: 'TestBot',
      } as any);
      expect(isForkCapableSession(restoredAcp)).toBe(false);
      expect(forkCapabilityError(restoredAcp)).toBe('fork_unsupported_backend');

      // A terminal marker stays forkable.
      const termId = 'restored-terminal-session';
      verifyAntigravityTransport({
        dataDir, sessionId: termId, transport: 'terminal', reattach: false,
      });
      const restoredTerm = makeSourceDs({ cliId: 'antigravity', sessionId: termId });
      expect(isForkCapableSession(restoredTerm)).toBe(true);

      // No marker (pre-marker / lost file) is not positive ACP evidence: keep
      // the historical terminal default forkable rather than false-refusing.
      const noMarker = makeSourceDs({ cliId: 'antigravity', sessionId: 'ancient-terminal-session' });
      expect(isForkCapableSession(noMarker)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('refuses a non-forkable CLI (e.g. opencode)', () => {
    const ds = makeSourceDs({ cliId: 'opencode' });
    expect(isForkCapableSession(ds)).toBe(false);
  });
});

describe('turnStartingCardStatus', () => {
  it('starts a live Grok turn as working, not starting', () => {
    const live = makeSourceDs({ cliId: 'grok' }, { workerReady: true });
    expect(turnStartingCardStatus(live, 'grok')).toBe('working');
    expect(turnStartingCardStatus(live, 'codex')).toBe('starting');
  });

  it('keeps Grok on starting until the worker has initialized', () => {
    const cold = makeSourceDs({ cliId: 'grok' }, { workerReady: false });
    expect(turnStartingCardStatus(cold, 'grok')).toBe('starting');
  });

  it('surfaces limited when a usage-limit state is present', () => {
    const limited = makeSourceDs({ cliId: 'grok' }, {
      workerReady: true,
      usageLimit: { retryLabel: 'later' } as DaemonSession['usageLimit'],
    });
    expect(turnStartingCardStatus(limited, 'grok')).toBe('limited');
  });

  // Repro: a Lark message steered into a RUNNING Codex App turn posts a fresh
  // status card. Same-turn screen_updates only PATCH on a status edge
  // (prevStatus !== lastScreenStatus), and the worker is already `working`, so
  // working→working never edges and a card posted as `starting` stays at
  // 「启动中…」 for the rest of the turn.
  it('starts a steered Codex App turn as working when the worker is already working', () => {
    const steered = makeSourceDs({ cliId: 'codex-app' }, { workerReady: true, lastScreenStatus: 'working' });
    expect(turnStartingCardStatus(steered, 'codex-app')).toBe('working');
  });

  // Unlike Grok (which projects working after init regardless of status),
  // Codex App must additionally observe `working`: a fresh turn on an
  // initialized-but-idle worker is a real cold turn and stays `starting` until
  // its first status edge.
  it('keeps an initialized but idle Codex App turn on starting', () => {
    const initializedIdle = makeSourceDs({ cliId: 'codex-app' }, { workerReady: true, lastScreenStatus: 'idle' });
    expect(turnStartingCardStatus(initializedIdle, 'codex-app')).toBe('starting');
  });

  // A cached `working` status left by a previous generation must not project
  // onto a card before the worker has initialized.
  it('keeps Codex App on starting before worker init even with a cached working status', () => {
    const coldCachedWorking = makeSourceDs({ cliId: 'codex-app' }, { workerReady: false, lastScreenStatus: 'working' });
    expect(coldCachedWorking.workerReady).toBe(false);
    expect(turnStartingCardStatus(coldCachedWorking, 'codex-app')).toBe('starting');
  });
});

describe('forkSession — frozen launch posture inheritance', () => {
  let registry: Map<string, DaemonSession>;

  beforeEach(() => {
    vi.clearAllMocks();
    registry = new Map();
    setActiveSessionsRegistry(registry);
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
  });

  it('forks a OnlyLoops session through daemon forkSession with pendingForkSession and source native ID', async () => {
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'onlyloops', larkAppId: 'cli_app_test' },
      botName: 'OnlyLoopsBot',
    } as any);
    const src = makeSourceDs({
      cliId: 'onlyloops',
      cliSessionId: 'fl_parent_daemon_1',
      sandbox: false,
      reasoningEffort: 'high',
    });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect(isForkCapableSession(src)).toBe(true);
    const res = await callFork(src);
    expect(res.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.cliId).toBe('onlyloops');
    expect(child.cliSessionId).toBe('fl_parent_daemon_1');
    expect(child.pendingForkSession).toBe(true);
    expect(child.reasoningEffort).toBe('high');
    expect(forkWorkerSpy).toHaveBeenCalledTimes(1);
    const childDs = forkWorkerSpy.mock.calls[0]?.[0] as DaemonSession;
    expect(childDs.session.pendingForkSession).toBe(true);
    expect(src.session.cliSessionId).toBe('fl_parent_daemon_1');
    expect(src.session.pendingForkSession).toBeFalsy();
  });

  it('prepares a shared child without handing the source ID to terminal fork', async () => {
    sharedForkMock.requestImpl = vi.fn().mockResolvedValue({ data: [{ id: 'settled-turn', status: 'completed' }] });

    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect(isForkCapableSession(src)).toBe(true);
    expect((await callFork(src)).ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.cliSessionId).toBeUndefined();
    expect(child.pendingForkSession).toBe(false);
    expect(child.sharedThreadOpening).toMatchObject({
      endpoint: 'unix:///tmp/server.sock', sourceThreadId: src.session.cliSessionId,
      sourceLastTurnId: 'settled-turn',
      cwd: '/tmp/project', projectRouteRevision: 1,
    });
    expect(src.session.cliSessionId).toBe('cli-native-src-abc');
    expect(src.session.existingAppServerEndpoint).toBe('unix:///tmp/server.sock');
    expect(sharedForkMock.requestImpl).toHaveBeenCalledExactlyOnceWith('thread/turns/list', {
      threadId: src.session.cliSessionId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    });

  });

  it('launches the server-fork child with hasHistory=false because history lives on the server thread', async () => {
    sharedForkMock.requestImpl = undefined;
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const childDs = forkWorkerSpy.mock.calls[0]?.[0] as DaemonSession;
    expect(childDs.hasHistory).toBe(false);
    expect(childDs.session.sharedThreadOpening?.sourceThreadId).toBe('cli-native-src-abc');
  });

  it('returns a distinct server-busy code when the source last turn is inProgress', async () => {
    sharedForkMock.requestImpl = async () => ({
      data: [{ id: 'turn-live', status: 'inProgress' }],
    });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const createdBefore = vi.mocked(sessionStore.createSession).mock.calls.length;
    // Distinct from local 'worker_busy': the command layer must show retry
    // guidance instead of enqueueing behind local idle edges that never fire
    // for an external client's server-side turn.
    await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_turn_in_progress' });
    // The boundary read happens before the child row is minted.
    expect(vi.mocked(sessionStore.createSession).mock.calls.length).toBe(createdBefore);
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('uses the legacy source read when the App Server lacks the list method', async () => {
    sharedForkMock.requestImpl = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Method not found'), { code: -32601 }))
      .mockResolvedValueOnce({ thread: { id: 'cli-native-src-abc', turns: [{ id: 'legacy-last', status: 'completed' }] } });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.sharedThreadOpening?.sourceLastTurnId).toBe('legacy-last');
  });

  it('falls back to the legacy read on Codex -32600 unknown-variant method rejection', async () => {
    sharedForkMock.requestImpl = vi.fn()
      .mockRejectedValueOnce(Object.assign(
        new Error('thread/turns/list: Invalid request: unknown variant `thread/turns/list`'),
        { code: -32600 },
      ))
      .mockResolvedValueOnce({ thread: { id: 'cli-native-src-abc', turns: [{ id: 'legacy-variant-last', status: 'completed' }] } });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.sharedThreadOpening?.sourceLastTurnId).toBe('legacy-variant-last');
    expect(sharedForkMock.requestImpl).toHaveBeenNthCalledWith(2, 'thread/read', {
      threadId: 'cli-native-src-abc', includeTurns: true,
    });
  });

  it('does not treat an unrelated -32600 invalid-request error as a missing method', async () => {
    sharedForkMock.requestImpl = vi.fn(async () => {
      throw Object.assign(new Error('Invalid request: missing field `threadId`'), { code: -32600 });
    });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_unavailable' });
    expect(sharedForkMock.requestImpl).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to full history for an unknown list parameter enum', async () => {
    sharedForkMock.requestImpl = vi.fn(async () => {
      throw Object.assign(new Error(
        'thread/turns/list: Invalid request: unknown variant `definitelyUnknown`, expected one of `notLoaded`, `summary`, `full`',
      ), { code: -32600 });
    });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_unavailable' });
    expect(sharedForkMock.requestImpl).toHaveBeenCalledTimes(1);
  });

  it('returns fork_source_unavailable without minting when the shared source read throws', async () => {
    sharedForkMock.requestImpl = async () => { throw new Error('websocket disconnected'); };
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const createdBefore = vi.mocked(sessionStore.createSession).mock.calls.length;
    await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_unavailable' });
    expect(vi.mocked(sessionStore.createSession).mock.calls.length).toBe(createdBefore);
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('returns fork_source_unavailable when the source read identity or turns are invalid', async () => {
    sharedForkMock.requestImpl = async () => ({ thread: { id: 'cli-native-src-abc' } });
    const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/server.sock' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_unavailable' });
  });

  it('maps a SharedThreadClient construction failure to fork_source_unavailable', async () => {
    sharedForkMock.ctorThrow = new Error('invalid endpoint');
    try {
      const src = makeSourceDs({ cliId: 'codex', existingAppServerEndpoint: 'stale-dirty-endpoint' });
      registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
      // Construction is inside the source-read try: the failure is a typed
      // refusal (so the command layer maps copy and cleans the anchor/group),
      // not an escape to the outer command catch that only logs.
      await expect(callFork(src)).resolves.toEqual({ ok: false, error: 'fork_source_unavailable' });
      expect(forkWorkerSpy).not.toHaveBeenCalled();
    } finally {
      sharedForkMock.ctorThrow = undefined;
    }
  });

  // ── THE P1 death-test: forking a SANDBOXED source must yield a SANDBOXED
  //    child. Without the sandbox-field inheritance in forkSession, the child
  //    row has sandbox=undefined and forkWorker(resume=true) writes it false —
  //    a silent credential-seal escape. Deleting any of these copies flips this
  //    assertion red (mutation has teeth). ──
  it('P1: a fork of a SANDBOXED source inherits the full sandbox seal', async () => {
    const src = makeSourceDs({
      sandbox: true,
      sandboxPaths: { readWrite: ['/tmp/project'], readOnly: ['/etc'], deny: ['/secret'] },
      sandboxHidePaths: ['/hide/me'],
      sandboxReadonlyPaths: ['/ro/here'],
      sandboxNetwork: false,
      sandboxNetworkPolicy: { version: 1, public: { mode: 'block' }, private: { mode: 'allowlist', rules: [{ cidr: '10.0.0.0/8' }] } },
      sandboxWithholdBotSecret: true,
    });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);

    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.sandbox).toBe(true);
    expect(child.sandboxPaths).toEqual({ readWrite: ['/tmp/project'], readOnly: ['/etc'], deny: ['/secret'] });
    expect(child.sandboxHidePaths).toEqual(['/hide/me']);
    expect(child.sandboxReadonlyPaths).toEqual(['/ro/here']);
    expect(child.sandboxNetwork).toBe(false);
    expect(child.sandboxNetworkPolicy).toEqual(src.session.sandboxNetworkPolicy);
    expect(child.sandboxNetworkPolicy).not.toBe(src.session.sandboxNetworkPolicy);
    expect(child.sandboxWithholdBotSecret).toBe(true);
  });

  // ── childOwnerOpenId: an admin forking someone else's session is stamped as
  //    the CHILD owner instead of inheriting the source owner. The stamp has to
  //    land on BOTH the persisted row and the runtime childDs (the latter feeds
  //    BOTMUX_OWNER_OPEN_ID into the CLI subprocess via applySessionOwnerEnv).
  //    Dropping the option on either copy must flip these red. ──
  it('childOwnerOpenId overrides owner on BOTH the persisted row and runtime childDs', async () => {
    const src = makeSourceDs();   // source owner = 'ou_owner'
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await forkSession(
      src.session.sessionId, 'oc_child', 'oc_child', 'group', 'chat',
      { forkWorkerImpl: forkWorkerSpy as any, childOwnerOpenId: 'ou_admin' },
    );
    expect(r.ok).toBe(true);

    // Persisted row (worker-pool.ts childSession.ownerOpenId).
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.ownerOpenId).toBe('ou_admin');

    // Runtime DaemonSession handed to forkWorker (feeds the worker owner env).
    const childDs = forkWorkerSpy.mock.calls[0][0] as DaemonSession;
    expect(childDs.ownerOpenId).toBe('ou_admin');
  });

  it('without childOwnerOpenId the child inherits the SOURCE owner (persisted + runtime)', async () => {
    const src = makeSourceDs();   // source owner = 'ou_owner'
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await forkSession(
      src.session.sessionId, 'oc_child', 'om_child_root', 'group', 'thread',
      { forkWorkerImpl: forkWorkerSpy as any },
    );
    expect(r.ok).toBe(true);

    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.ownerOpenId).toBe('ou_owner');
    const childDs = forkWorkerSpy.mock.calls[0][0] as DaemonSession;
    expect(childDs.ownerOpenId).toBe('ou_owner');
  });

  it('P1: a fork of an explicitly UN-sandboxed source stays un-sandboxed (false travels, not just true)', async () => {
    const src = makeSourceDs({ sandbox: false, sandboxNetwork: true });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.sandbox).toBe(false);
  });

  it('preserves service tier, scratch storage, denied paths and the worktree admission decision without shared objects', async () => {
    const src = makeSourceDs({ sandbox: 'scratch',
      serviceTier: 'priority',
      sandboxScratch: { storage: 'tmpfs', tmpfsSizeMb: 192, denyPaths: ['/private'], network: false },
      autoWorktreeFallbackDir: '/tmp/project' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.sandbox).toBe('scratch');
    expect(child.sandboxScratch).toEqual(src.session.sandboxScratch);
    expect(child.sandboxScratch).not.toBe(src.session.sandboxScratch);
    expect(child.serviceTier).toBe(src.session.serviceTier);
    expect(child.autoWorktreeFallbackDir).toBe('/tmp/project');
    child.sandboxScratch!.denyPaths!.push('/child-only');
    expect(src.session.sandboxScratch!.denyPaths).toEqual(['/private']);
  });

  // ── P2: the per-session reasoningEffort override + the agentFrozen marker
  //    must ride along, else sessionAgentConfig re-freezes from the live bot
  //    config and the clone silently drops the source's launch identity. ──
  it('P2: reasoningEffort / backend variant / cliRuntime / cliPathOverride / cliConfigDir / wrapperCli / agentFrozen inherited', async () => {
    const src = makeSourceDs({
      reasoningEffort: 'xhigh',
      modelBackendVariant: 'max',
      cliRuntime: {
        id: 'custom-claude',
        displayName: 'Custom Claude',
        executable: '/opt/custom/claude',
        source: 'configured',
        update: { provider: 'self' },
      },
      cliPathOverride: '/opt/custom/claude',
      cliConfigDir: '~/.claude-api',
      wrapperCli: 'ttadk',
      agentFrozen: true,
    });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.reasoningEffort).toBe('xhigh');
    expect(child.modelBackendVariant).toBe('max');
    expect(child.cliRuntime).toEqual(src.session.cliRuntime);
    expect(child.cliRuntime).not.toBe(src.session.cliRuntime);
    expect(child.cliPathOverride).toBe('/opt/custom/claude');
    // The fork resumes the source transcript, which lives under the source profile.
    expect(child.cliConfigDir).toBe('~/.claude-api');
    expect(child.wrapperCli).toBe('ttadk');
    expect(child.agentFrozen).toBe(true);
  });

  // ── The model is not FROZEN (it resolves from the live bot config at every
  //    spawn, so a same-CLI clone matches the source automatically), but the
  //    record of what the source last launched with must still travel: a source
  //    pinned to a CLI the bot no longer runs relies on that record (rule 3), and
  //    a child without it would cold-spawn on the CLI default instead. ──
  it('copies the last-launched model record so a CLI-mismatched fork keeps its model', async () => {
    // Bot now runs claude-code; the source session is pinned to codex.
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test', model: 'opus' },
      botName: 'TestBot',
    } as any);
    const src = makeSourceDs({ cliId: 'codex', model: 'gpt-5.6' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.cliId).toBe('codex');
    expect(child.model).toBe('gpt-5.6');   // not undefined, and not the bot's `opus`
  });

  // ── An EXPLICIT per-trigger override, however, must reach the clone: it lives
  //    on the runtime session (in-memory, never persisted), so forkSession has
  //    to hand it to the child ds or the fork silently drops to the bot default. ──
  it('inherits only an explicit topic pin, preserving provenance without aliasing', async () => {
    const pin = { model: 'sonnet', effort: 'high' as const, source: 'topic-header' as const, setBy: 'owner', setAt: '2026-11-06T00:00:00Z' };
    const src = makeSourceDs({ modelPin: pin }); registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.modelPin).toEqual(pin); expect(child.modelPin).not.toBe(src.session.modelPin);
  });

  it('carries an explicit per-trigger model override onto the child runtime session', async () => {
    const src = makeSourceDs({}, { spawnModelOverride: 'gpt-5.6-terra' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const [childDs] = forkWorkerSpy.mock.calls[0] as [DaemonSession];
    expect(childDs.spawnModelOverride).toBe('gpt-5.6-terra');
    // …and it stays out of the persisted row.
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.model).toBeUndefined();
  });

  it('carries temporary capacity ownership to the child without aliasing the parent', async () => {
    const src = makeSourceDs({}, { spawnModelOverride: 'gpt-5.6-terra',
      codexCapacityOverride: { model: 'gpt-5.6-terra', previousSpawnModelOverride: 'trigger-model' } });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    expect((await callFork(src)).ok).toBe(true);
    const [childDs] = forkWorkerSpy.mock.calls[0] as [DaemonSession];
    expect(childDs.codexCapacityOverride).toEqual(src.codexCapacityOverride);
    expect(childDs.codexCapacityOverride).not.toBe(src.codexCapacityOverride);
  });

  // ── The larkAppId gap codex caught: the persisted child row must carry the
  //    bot identity so a restart before the child's first spawn doesn't
  //    misattribute it to getAllBots()[0]. ──
  it('sets larkAppId on the persisted child row (bot identity survives restart)', async () => {
    const src = makeSourceDs();
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.larkAppId).toBe('cli_app_test');
  });

  it('records provenance (forkedFrom) + one-shot pendingForkSession + source CLI id', async () => {
    const src = makeSourceDs({ cliSessionId: 'cli-native-src-abc' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);

    const r = await callFork(src);
    expect(r.ok).toBe(true);
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child.forkedFrom).toBe('src-sess-1');
    expect(child.pendingForkSession).toBe(true);
    // Child's cliSessionId points at the SOURCE's CLI id for the first fork spawn.
    expect(child.cliSessionId).toBe('cli-native-src-abc');
  });

  it('seeds a topic fork with its task metadata, effective cwd, and first turn', async () => {
    const src = makeSourceDs(
      { workingDir: '/persisted/project' },
      { workingDir: '/effective/project' },
    );
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const buildInitialPrompt = vi.fn((childSessionId: string) => ({
      content: `wrapped task for ${childSessionId}`,
    }));

    const result = await forkSession(
      src.session.sessionId,
      'oc_child',
      'om_child_root',
      'group',
      'thread',
      {
        forkWorkerImpl: forkWorkerSpy as any,
        childTitle: '🔱 investigate cleanup',
        forkTaskText: 'investigate cleanup',
        larkThreadId: 'omt_child',
        buildInitialPrompt,
        turnId: 'om_fork_command',
        senderOpenId: 'ou_trigger',
        senderIsBot: false,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    const childSessionId = result.childSessionId;
    const child = vi.mocked(sessionStore.createSession).mock.results[0].value as Session;
    expect(child).toMatchObject({
      title: '🔱 investigate cleanup',
      forkTaskText: 'investigate cleanup',
      larkThreadId: 'omt_child',
      workingDir: '/effective/project',
      lastUserPrompt: 'investigate cleanup',
      lastCliInput: `wrapped task for ${childSessionId}`,
      lastCallerOpenId: 'ou_trigger',
      quoteTargetId: 'om_fork_command',
      quoteTargetSenderOpenId: 'ou_trigger',
      quoteTargetSenderIsBot: false,
    });
    expect(buildInitialPrompt).toHaveBeenCalledWith(childSessionId);
    expect(forkWorkerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/effective/project' }),
      { content: `wrapped task for ${childSessionId}` },
      { resume: true, turnId: 'om_fork_command' },
    );
  });

  it('cold-spawns the child worker with resume=true and never touches the source', async () => {
    const src = makeSourceDs();
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const sourceSnapshot = JSON.stringify(src.session);

    const r = await callFork(src);
    expect(r.ok).toBe(true);

    // forkWorker called with (childDs, '', resume=true)
    expect(forkWorkerSpy).toHaveBeenCalledTimes(1);
    const [childDs, prompt, resume] = forkWorkerSpy.mock.calls[0];
    expect(prompt).toBe('');
    expect(resume).toBe(true);
    expect(childDs.session.forkedFrom).toBe('src-sess-1');
    // Child runtime row carries bot identity + a FRESH card (never the source's).
    expect(childDs.larkAppId).toBe('cli_app_test');
    expect(childDs.streamCardId).toBeUndefined();

    // Source session object is byte-for-byte unchanged.
    expect(JSON.stringify(src.session)).toBe(sourceSnapshot);
    expect(src.worker).toBeNull();
    // Source still registered at its own anchor.
    expect(registry.get(sessionKey('om_source_root', 'cli_app_test'))).toBe(src);
  });
});

describe('forkSession — refusals', () => {
  let registry: Map<string, DaemonSession>;

  beforeEach(() => {
    vi.clearAllMocks();
    registry = new Map();
    setActiveSessionsRegistry(registry);
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
  });

  it('session_not_active when the source id is not registered', async () => {
    const r = await forkSession('nope', 'oc_child', 'oc_child', 'group', 'chat', { forkWorkerImpl: forkWorkerSpy as any });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('session_not_active');
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('fork_unsupported_backend for an externally adopted codex-app source', async () => {
    const src = makeSourceDs({ cliId: 'codex-app', projectImportSource: 'adopt' });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const r = await callFork(src);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('fork_unsupported_backend');
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('adopt_not_forkable for an adopted source', async () => {
    const src = makeSourceDs();
    src.session.adoptedFrom = { tmuxTarget: '0:1.0', originalCliPid: 999, cwd: '/tmp/project' } as any;
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const r = await callFork(src);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('adopt_not_forkable');
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('not_started_yet when the source has no CLI-native id to fork from', async () => {
    const src = makeSourceDs({ cliSessionId: undefined });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const r = await callFork(src);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('not_started_yet');
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('worker_busy when the source is mid-turn', async () => {
    const src = makeSourceDs({}, { lastScreenStatus: 'running', worker: { killed: false } as any });
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    const r = await callFork(src);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('worker_busy');
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });
});

/**
 * sessionAgentConfig — /cli cliLaunchSnapshot model resolution WIRING.
 *
 * The unit-level model contract lives in session-launch-model.test.ts (it tests
 * resolveSessionLaunchModel directly). These tests guard the CALL SITE: that the
 * snapshot branch actually routes model through that live resolution AFTER it
 * stamps ds.session.cliId = selected.cliId, rather than freezing the (null)
 * snapshot model. Reverting the fix to `model = selected.model ?? undefined`
 * reddens the "same-CLI keeps bot model" and "override wins" cases here — which
 * the function-level tests cannot catch.
 */
describe('sessionAgentConfig — /cli snapshot model wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
  });

  const pendingSnapshot = (cliId: any) => ({
    version: 1 as const,
    state: 'pending' as const,
    entryId: cliId,
    cliId,
    cliRuntime: null,
    cliPathOverride: null,
    wrapperCli: null,
    model: null,
    reasoningEffort: null,
    launchShell: null,
    startupCommands: [] as string[],
  });

  // A fresh /cli-selected session: no history, no model of its own, pending snapshot.
  const selectedDs = (cliId: any, dsOverrides: Partial<DaemonSession> = {}) =>
    makeSourceDs(
      { cliId: undefined, cliSessionId: undefined, agentFrozen: false, model: undefined, cliLaunchSnapshot: pendingSnapshot(cliId) as any },
      dsOverrides,
    );

  it('leaks no bot model across a cross-CLI selection (/cli codex on a claude bot)', () => {
    const ds = selectedDs('codex');
    const cfg = sessionAgentConfig(ds, { cliId: 'claude-code', model: 'opus' });
    expect(cfg.cliId).toBe('codex');
    expect(cfg.model).toBeUndefined();          // opus must NOT reach codex
    expect(ds.session.cliId).toBe('codex');     // snapshot resolved onto the session
    expect(ds.session.agentFrozen).toBe(true);
  });

  it('keeps the bot model for a same-CLI selection (/cli codex on a codex bot)', () => {
    const ds = selectedDs('codex');
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', model: 'gpt-5.6' });
    expect(cfg.model).toBe('gpt-5.6');          // same CLI → live bot model applies (== /restart)
  });

  it('clears a Codex service tier only when a cross-CLI selection resolves', () => {
    const ds = selectedDs('claude-code', {});
    ds.session.serviceTier = 'priority';
    const cfg = sessionAgentConfig(ds, { cliId: 'codex' });
    expect(cfg.cliId).toBe('claude-code');
    expect(cfg.serviceTier).toBeUndefined();
    expect(ds.session.serviceTier).toBe('inherit');
    expect(ds.session.agentFrozen).toBe(true);
  });

  it('keeps a Codex service tier for a same-CLI selection', () => {
    const ds = selectedDs('codex', {});
    ds.session.serviceTier = 'priority';
    const cfg = sessionAgentConfig(ds, { cliId: 'codex' });
    expect(cfg.serviceTier).toBe('priority');
    expect(ds.session.serviceTier).toBe('priority');
  });

  it('honors a per-trigger spawnModelOverride on a /cli session', () => {
    const ds = selectedDs('codex', { spawnModelOverride: 'gpt-5.6-terra' } as any);
    const cfg = sessionAgentConfig(ds, { cliId: 'claude-code', model: 'opus' });
    expect(cfg.model).toBe('gpt-5.6-terra');    // override wins even on cross-CLI
  });

  it('freezes a TraeX backend variant for the session launch identity', () => {
    const ds = makeSourceDs({ cliId: 'traex', agentFrozen: false });
    const first = sessionAgentConfig(ds, { cliId: 'traex', modelBackendVariant: 'max' });
    expect(first.modelBackendVariant).toBe('max');
    expect(ds.session.modelBackendVariant).toBe('max');

    const resumed = sessionAgentConfig(ds, { cliId: 'traex', modelBackendVariant: 'standard' });
    expect(resumed.modelBackendVariant).toBe('max');
  });

  it('keeps old frozen sessions without a variant in inherit mode', () => {
    const ds = makeSourceDs({ cliId: 'traex', agentFrozen: true });
    const cfg = sessionAgentConfig(ds, { cliId: 'traex', modelBackendVariant: 'max' });
    expect(cfg.modelBackendVariant).toBeUndefined();
  });

  it('freezes Forge x TraeX launch mode from bot config', () => {
    const ds = makeSourceDs({ cliId: 'traex', agentFrozen: false });
    const cfg = sessionAgentConfig(ds, { cliId: 'traex', cliLaunchMode: 'forge-traex' });
    expect(cfg.cliLaunchMode).toBe('forge-traex');
    expect(ds.session.cliLaunchMode).toBe('forge-traex');
    expect(ds.session.agentFrozen).toBe(true);
  });

  it('repairs a stale backend variant from a frozen non-TraeX session', () => {
    const ds = makeSourceDs({
      cliId: 'codex',
      agentFrozen: true,
      modelBackendVariant: 'max',
    });

    const cfg = sessionAgentConfig(ds, { cliId: 'codex' });

    expect(cfg.modelBackendVariant).toBeUndefined();
    expect(ds.session.modelBackendVariant).toBeUndefined();
  });
});


describe('sessionAgentConfig — service tier without /cli selection', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['default', 'priority', 'ultrafast'] as const)(
    'clears %s when the Bot switches CLI before the first fork', (serviceTier) => {
      const ds = makeSourceDs({ cliId: undefined, agentFrozen: false, serviceTier });
      const cfg = sessionAgentConfig(ds, { cliId: 'claude-code' });
      expect(cfg.cliId).toBe('claude-code');
      expect(cfg.serviceTier).toBeUndefined();
      expect(ds.session.serviceTier).toBe('inherit');
      expect(sessionStore.updateSession).toHaveBeenLastCalledWith(expect.objectContaining({
        cliId: 'claude-code', agentFrozen: true, serviceTier: 'inherit',
      }));
      expect(sessionAgentConfig(ds, { cliId: 'codex' }).serviceTier).toBeUndefined();
    },
  );

  it('preserves the tier when the session already froze a Codex CLI', () => {
    const ds = makeSourceDs({ cliId: 'codex', agentFrozen: true, serviceTier: 'priority' });
    const cfg = sessionAgentConfig(ds, { cliId: 'claude-code' });
    expect(cfg.cliId).toBe('codex');
    expect(cfg.serviceTier).toBe('priority');
    expect(ds.session.serviceTier).toBe('priority');
  });

  it.each(['codex', 'claude-code'] as const)('resolves the tier after the store restores a stale %s row', (cliId) => {
    const ds = makeSourceDs({ cliId: undefined, agentFrozen: false, serviceTier: undefined });
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(session => {
      session.serviceTier = 'priority';
    });
    const cfg = sessionAgentConfig(ds, { cliId });
    expect(cfg.serviceTier).toBe(cliId === 'codex' ? 'priority' : undefined);
    expect(ds.session.serviceTier).toBe(cliId === 'codex' ? 'priority' : 'inherit');
  });
});


describe('sessionAgentConfig — group defaults', () => {
  const topic = (overrides: Partial<Session> = {}) => makeSourceDs({
    cliId: 'codex', cliSessionId: undefined, agentFrozen: false,
    groupDefaultModels: { codex: { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' } },
    ...overrides,
  });
  const bot = { cliId: 'codex', model: 'gpt-5.5', reasoningEffort: 'medium' } as const;

  it.each([false, true])('applies group effort with agentFrozen=%s without changing CLI', (agentFrozen) => {
    const ds = topic({ agentFrozen });
    const cfg = sessionAgentConfig(ds, bot);
    expect(cfg.cliId).toBe('codex');
    expect(cfg.model).toBe('gpt-5.6-sol');
    expect(cfg.reasoningEffort).toBe('ultra');
  });

  it('preserves explicit session effort', () => {
    expect(sessionAgentConfig(topic({ reasoningEffort: 'high' }), bot).reasoningEffort).toBe('high');
  });

  it('ignores captured group settings when session becomes chat scope after creation', () => {
    const ds = topic({
      scope: undefined,
      serviceTier: 'priority',
      groupDefaultModels: { codex: { model: 'gpt-5.6-sol', reasoningEffort: 'ultra', serviceTier: 'ultrafast' } },
    });
    ds.session.scope = 'chat';
    const cfg = sessionAgentConfig(ds, bot);
    expect(cfg.model).toBe('gpt-5.5');
    expect(cfg.reasoningEffort).toBe('medium');
    expect(cfg.serviceTier).toBe('priority');
    expect(ds.session.serviceTier).toBe('priority');
  });

  it('applies group serviceTier on first freeze, preserves explicit frozen tier, and excludes codex-app', () => {
    const ds = topic({ serviceTier: 'priority', groupDefaultModels: { codex: { model: 'gpt-5.6-sol', serviceTier: 'default' } } });
    expect(sessionAgentConfig(ds, bot).serviceTier).toBe('default');
    expect(ds.session.serviceTier).toBe('default');

    const frozen = topic({ agentFrozen: true, serviceTier: 'priority', groupDefaultModels: { codex: { model: 'gpt-5.6-sol', serviceTier: 'default' } } });
    expect(sessionAgentConfig(frozen, bot).serviceTier).toBe('priority');

    const codexApp = topic({
      cliId: 'codex-app',
      serviceTier: 'priority',
      groupDefaultModels: { codex: { model: 'gpt-5.6-sol', serviceTier: 'default' } },
    });
    const appCfg = sessionAgentConfig(codexApp, { cliId: 'codex-app', model: 'gpt-bot' });
    expect(appCfg.model).toBe('gpt-bot');
    expect(appCfg.serviceTier).toBe('priority');
  });

  it('R1 follow-up P2-1: promotion re-arm resolves the thread group tier after a transient chat first launch', () => {
    // The schedule task-position path first forks under a transient chat scope
    // and promotes the same session to thread when the topic root materializes
    // (session-manager/daemon promotion sites re-arm serviceTier from the frozen
    // group snapshot). This locks the resolver contract that re-arm relies on.
    const ds = topic({
      serviceTier: 'priority',
      groupDefaultModels: { codex: { model: 'gpt-group', serviceTier: 'ultrafast' } },
    });
    const botWithTier = { cliId: 'codex', model: 'gpt-bot', serviceTier: 'priority' };
    ds.session.scope = 'chat';
    expect(sessionAgentConfig(ds, botWithTier as any).serviceTier).toBe('priority');
    // Promotion boundary action (mirrors the two promotion sites).
    ds.session.scope = 'thread';
    const promotedTier = resolveSessionGroupSettings(ds, 'codex').serviceTier;
    expect(promotedTier).toBe('ultrafast');
    ds.session.serviceTier = promotedTier;
    expect(sessionAgentConfig(ds, botWithTier as any).serviceTier).toBe('ultrafast');
  });

  it('R2 P1: does not write a group tier back onto a bound App Server attachment', () => {
    // openSharedThread resets serviceTier to 'inherit' and binds
    // existingAppServerEndpoint before the first fork; the first-freeze group
    // write must not undo that, or worker.ts attachment guard rejects the launch.
    const ds = topic({
      agentFrozen: false,
      serviceTier: 'inherit',
      existingAppServerEndpoint: 'ws://127.0.0.1:47321',
      groupDefaultModels: { codex: { model: 'gpt-group', serviceTier: 'ultrafast' } },
    });
    const cfg = sessionAgentConfig(ds, bot);
    expect(cfg.serviceTier).toBeUndefined();
    expect(ds.session.serviceTier).toBe('inherit');
  });

  it('R2 P1 defense: an App Server attachment launch never carries an explicit tier', () => {
    const ds = topic({
      agentFrozen: true,
      serviceTier: 'ultrafast',
      existingAppServerEndpoint: 'ws://127.0.0.1:47321',
      groupDefaultModels: { codex: { model: 'gpt-group', serviceTier: 'ultrafast' } },
    });
    const cfg = sessionAgentConfig(ds, bot);
    expect(cfg.serviceTier).toBeUndefined();
  });

  it('R2 P2: applies the group tier for Codex instance-pool sessions born agentFrozen', () => {
    const binding = { version: 1 as const, source: 'pool' as const, instanceId: 'a', cliId: 'codex' as const, codexHome: '/tmp/codex-a', authMode: 'isolated' as const };
    const ds = topic({
      agentFrozen: true,
      serviceTier: 'priority',
      cliInstanceBinding: binding as any,
      groupDefaultModels: { codex: { model: 'gpt-group', serviceTier: 'ultrafast' } },
    });
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', model: 'gpt-bot', serviceTier: 'priority' } as any);
    expect(cfg.model).toBe('gpt-group');
    expect(cfg.serviceTier).toBe('ultrafast');
    expect(ds.session.serviceTier).toBe('ultrafast');
  });

  it('R2 P2 control: a pool session in chat scope keeps the Bot tier', () => {
    const binding = { version: 1 as const, source: 'pool' as const, instanceId: 'a', cliId: 'codex' as const, codexHome: '/tmp/codex-a', authMode: 'isolated' as const };
    const ds = topic({
      agentFrozen: true,
      serviceTier: 'priority',
      cliInstanceBinding: binding as any,
      scope: 'chat',
      groupDefaultModels: { codex: { model: 'gpt-group', serviceTier: 'ultrafast' } },
    });
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', model: 'gpt-bot', serviceTier: 'priority' } as any);
    expect(cfg.serviceTier).toBe('priority');
  });
});

describe('forkClosedSession（/resume <别处的 id>：从已关闭记录复制）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
    setActiveSessionsRegistry(new Map());
  });

  const closedRow = (overrides: Partial<Session> = {}): Session => ({
    ...makeSourceDs({ status: 'closed', closedAt: new Date().toISOString(), sandbox: true, reasoningEffort: 'high', ...overrides }).session,
  });
  const callClosedFork = (row: Session) => {
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(row);
    return forkClosedSession(row.sessionId, 'oc_here', 'om_here_root', 'group', 'thread', {
      forkWorkerImpl: forkWorkerSpy as any,
      childOwnerOpenId: 'ou_resumer',
    });
  };

  it('已关闭的 Antigravity scratch 记录（无上报身份，退回冻结值）返回 scratch 专用错误而非通用不支持', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', '');
    try {
      const row = closedRow({ cliId: 'antigravity', sandbox: 'scratch' });
      expect(await callClosedFork(row)).toEqual({ ok: false, error: 'fork_scratch_unsupported' });
      expect(forkWorkerSpy).not.toHaveBeenCalled();
      // Env-forced scratch on a row frozen off hits the same refusal.
      vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
      expect(await callClosedFork(closedRow({ cliId: 'antigravity', sandbox: false })))
        .toEqual({ ok: false, error: 'fork_scratch_unsupported' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('在目标锚点铸出带完整上下文的子会话，原关闭记录不动', async () => {
    const row = closedRow();
    const before = structuredClone(row);
    const registry = new Map<string, DaemonSession>();
    setActiveSessionsRegistry(registry);
    const res = await callClosedFork(row);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const child = vi.mocked(sessionStore.updateSession).mock.calls.map(c => c[0]).find(s => s.sessionId === res.childSessionId)!;
    expect(child).toMatchObject({
      chatId: 'oc_here', rootMessageId: 'om_here_root', scope: 'thread',
      forkedFrom: row.sessionId, pendingForkSession: true, cliSessionId: 'cli-native-src-abc',
      sandbox: true, reasoningEffort: 'high', larkAppId: 'cli_app_test', ownerOpenId: 'ou_resumer',
    });
    expect(registry.get(sessionKey('om_here_root', 'cli_app_test'))?.session.sessionId).toBe(res.childSessionId);
    expect(forkWorkerSpy).toHaveBeenCalledTimes(1);
    expect(row).toEqual(before);
  });

  it('revalidates source lane before a cross-location closed resume mints a child', async () => {
    const row = closedRow({ readOnlySessionLane: 'unrestricted' });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(row);
    const revalidateReadOnly = vi.fn(() => 'bot_readonly_session_lane_mismatch');
    const result = await forkClosedSession(row.sessionId, 'oc_here', 'om_here_root', 'group', 'thread', {
      forkWorkerImpl: forkWorkerSpy as any,
      revalidateReadOnly,
    });
    expect(result).toEqual({ ok: false, error: 'bot_readonly_session_lane_mismatch' });
    expect(revalidateReadOnly).toHaveBeenCalledOnce();
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('refuses to carry bridge-internal provenance into a different chat', async () => {
    const row = closedRow({
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal', source: 'im-user-bridge' },
      substituteTranscriptDelivery: true,
      readOnlyExtensions: [],
    });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(row);
    const result = await callClosedFork(row);
    expect(result).toEqual({ ok: false, error: 'cross_chat_bridge_trust_unproven' });
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('两个复制请求并发打到同一个空锚点：先注册者胜出，后到者不会把它替换/关掉', async () => {
    const row = closedRow();
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(row);
    const registry = new Map<string, DaemonSession>();
    setActiveSessionsRegistry(registry);
    const go = () => forkClosedSession(row.sessionId, 'oc_here', 'om_here_root', 'group', 'thread', {
      forkWorkerImpl: forkWorkerSpy as any,
    });
    const [a, b] = await Promise.all([go(), go()]);
    const oks = [a, b].filter(r => r.ok);
    expect(oks).toHaveLength(1);
    expect([a, b].find(r => !r.ok)).toEqual({ ok: false, error: 'target_chat_has_session' });
    const winner = registry.get(sessionKey('om_here_root', 'cli_app_test'));
    expect(winner?.session.sessionId).toBe((oks[0] as { childSessionId: string }).childSessionId);
    expect(winner?.session.status).toBe('active');
    expect(forkWorkerSpy).toHaveBeenCalledTimes(1);
  });

  it('排队等目标锁期间源会话被回收：进锁后复查源，拒绝 workspace_retired 且不铸子会话', async () => {
    const row = closedRow();
    const retired = { ...row, workspaceRetirement: { operationId: 'op', workspacePath: '/tmp/project' } as any };
    vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(row).mockReturnValue(retired);
    vi.mocked(sessionStore.createSession).mockClear();
    const res = await forkClosedSession(row.sessionId, 'oc_here', 'om_here_root', 'group', 'thread', {
      forkWorkerImpl: forkWorkerSpy as any,
    });
    expect(res).toEqual({ ok: false, error: 'workspace_retired' });
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('已关闭的 Codex/TraeX 会话无法确认是否以 RPC 启动：fail closed', async () => {
    for (const cliId of ['codex', 'traex'] as const) {
      expect(await callClosedFork(closedRow({ cliId }))).toEqual({ ok: false, error: 'fork_unsupported_backend' });
    }
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('会话群顶层（chat-scope）复制成功后把子会话登记为常驻；子话题与非会话群不登记', async () => {
    const row = closedRow();
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(row);
    sessionGroups.groups = new Set(['oc_group']);
    sessionGroups.touch.mockClear();
    setActiveSessionsRegistry(new Map());
    const chat = await forkClosedSession(row.sessionId, 'oc_group', 'oc_group', 'group', 'chat', { forkWorkerImpl: forkWorkerSpy as any });
    expect(chat.ok).toBe(true);
    expect(sessionGroups.touch).toHaveBeenCalledWith('oc_group', (chat as { childSessionId: string }).childSessionId);
    sessionGroups.touch.mockClear();
    setActiveSessionsRegistry(new Map());
    expect((await forkClosedSession(row.sessionId, 'oc_group', 'om_sub_root', 'group', 'thread', { forkWorkerImpl: forkWorkerSpy as any })).ok).toBe(true);
    setActiveSessionsRegistry(new Map());
    expect((await forkClosedSession(row.sessionId, 'oc_plain', 'oc_plain', 'group', 'chat', { forkWorkerImpl: forkWorkerSpy as any })).ok).toBe(true);
    expect(sessionGroups.touch).not.toHaveBeenCalled();
    sessionGroups.groups = new Set();
  });

  it('关闭行缺少 larkAppId：拒绝而不是回退到其它 bot 的身份', async () => {
    expect(await callClosedFork(closedRow({ larkAppId: undefined }))).toEqual({ ok: false, error: 'not_found' });
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('只接受已关闭、未回收、可 fork 的记录', async () => {
    expect(await callClosedFork(closedRow({ status: 'active' }))).toEqual({ ok: false, error: 'not_closed' });
    expect(await callClosedFork(closedRow({ workspaceRetirement: { operationId: 'op', workspacePath: '/tmp/p' } as any })))
      .toEqual({ ok: false, error: 'workspace_retired' });
    expect(await callClosedFork(closedRow({ cliId: 'codex-app' }))).toEqual({ ok: false, error: 'fork_unsupported_backend' });
    expect(await callClosedFork(closedRow({ cliSessionId: undefined }))).toEqual({ ok: false, error: 'not_started_yet' });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(undefined);
    expect(await forkClosedSession('missing', 'oc_here', 'om_here_root', 'group', 'thread')).toEqual({ ok: false, error: 'not_found' });
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });
});

describe('forkSession：等目标锁期间源会话变化', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getBot).mockReturnValue({
      config: { cliId: 'claude-code', larkAppId: 'cli_app_test' },
      botName: 'TestBot',
    } as any);
  });

  const forkWhileTargetLocked = async (mutate: (src: DaemonSession, registry: Map<string, DaemonSession>) => void) => {
    const registry = new Map<string, DaemonSession>();
    setActiveSessionsRegistry(registry);
    const src = makeSourceDs();
    registry.set(sessionKey('om_source_root', 'cli_app_test'), src);
    vi.mocked(sessionStore.createSession).mockClear();
    let release: (() => void) | undefined;
    const held = withActiveSessionKeyLock(registry, sessionKey('oc_child', 'cli_app_test'), () => new Promise<void>(r => { release = r; }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // Source guards pass now; the fork then queues behind the held target lock.
    const pending = callFork(src);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mutate(src, registry);
    release!();
    await held;
    return pending;
  };

  it('源会话开始新一轮：拒绝 worker_busy，不铸子会话', async () => {
    const res = await forkWhileTargetLocked(src => {
      src.worker = { killed: false } as any;
      src.lastScreenStatus = 'working' as any;
    });
    expect(res).toEqual({ ok: false, error: 'worker_busy' });
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('源会话被关闭：拒绝 session_not_active，不铸子会话', async () => {
    const res = await forkWhileTargetLocked((src, registry) => {
      src.session.status = 'closed';
      registry.clear();
    });
    expect(res).toEqual({ ok: false, error: 'session_not_active' });
    expect(sessionStore.createSession).not.toHaveBeenCalled();
  });

  it.each(['native source changed', 'command withdrawn'] as const)('revalidates the queued fork at commit when the %s', async change => {
    const src = makeSourceDs();
    const registry = new Map([[sessionKey('om_source_root', 'cli_app_test'), src]]);
    setActiveSessionsRegistry(registry);

    const result = await forkSession(src.session.sessionId, 'oc_child', 'oc_child', 'group', 'chat', {
      forkWorkerImpl: forkWorkerSpy as any,
      expectedSourceCliSessionId: src.session.cliSessionId,
      checkSourceMessage: async () => {
        await Promise.resolve();
        if (change === 'command withdrawn') return 'source_withdrawn';
        src.session.cliSessionId = 'cli-replacement';
      },
    });

    expect(result).toEqual({ ok: false, error: change === 'command withdrawn' ? 'source_withdrawn' : 'source_changed' });
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });

  it('rechecks readonly admission after the source lookup and before minting a child', async () => {
    const src = makeSourceDs({ readOnlySessionLane: 'unrestricted' });
    const registry = new Map([[sessionKey('om_source_root', 'cli_app_test'), src]]);
    setActiveSessionsRegistry(registry);
    const revalidateReadOnly = vi.fn(() => 'bot_readonly_policy_changed');
    const result = await forkSession(src.session.sessionId, 'oc_child', 'oc_child', 'group', 'chat', {
      forkWorkerImpl: forkWorkerSpy as any,
      checkSourceMessage: async () => { await Promise.resolve(); },
      revalidateReadOnly,
    });
    expect(result).toEqual({ ok: false, error: 'bot_readonly_policy_changed' });
    expect(revalidateReadOnly).toHaveBeenCalledWith(src);
    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(forkWorkerSpy).not.toHaveBeenCalled();
  });
});

describe('sessionAgentConfig — cliConfigDir (Claude config profile) is frozen per session', () => {
  it('freezes the bot profile on first fork and ignores later bot edits', () => {
    const ds = makeSourceDs({ agentFrozen: false, cliConfigDir: undefined });
    const first = sessionAgentConfig(ds, { cliId: 'claude-code', cliConfigDir: '~/.claude-api' });
    expect(first.cliConfigDir).toBe('~/.claude-api');
    expect(ds.session.cliConfigDir).toBe('~/.claude-api');
    // The transcript lives in the frozen profile: a resume must not follow the bot.
    const again = sessionAgentConfig(ds, { cliId: 'claude-code', cliConfigDir: '~/.claude-other' });
    expect(again.cliConfigDir).toBe('~/.claude-api');
  });

  it('never back-fills a profile into a session frozen by an older build', () => {
    const ds = makeSourceDs({ agentFrozen: true, cliConfigDir: undefined });
    const cfg = sessionAgentConfig(ds, { cliId: 'claude-code', cliConfigDir: '~/.claude-api' });
    expect(cfg.cliConfigDir).toBeUndefined();
    expect(ds.session.cliConfigDir).toBeUndefined();
  });

  it('never hands a profile to an adopted session (it wraps an external CLI on the default root)', () => {
    const adoptedFrom = { source: 'tmux' as const, tmuxTarget: 'ext-pane', cwd: '/repo' };
    const fresh = makeSourceDs({ agentFrozen: false, cliConfigDir: undefined, adoptedFrom });
    expect(sessionAgentConfig(fresh, { cliId: 'claude-code', cliConfigDir: '~/.claude-api' }).cliConfigDir).toBeUndefined();
    expect(fresh.session.cliConfigDir).toBeUndefined();
    // a row an older build froze with the bot profile must not reach the spawn either
    const legacy = makeSourceDs({ agentFrozen: true, cliConfigDir: '~/.claude-api', adoptedFrom });
    expect(sessionAgentConfig(legacy, { cliId: 'claude-code' }).cliConfigDir).toBeUndefined();
  });

  it('drops the profile for a CLI that does not support it', () => {
    const ds = makeSourceDs({ cliId: 'traex', agentFrozen: false, cliConfigDir: undefined });
    const cfg = sessionAgentConfig(ds, { cliId: 'traex', cliConfigDir: '~/.claude-api' });
    expect(cfg.cliConfigDir).toBeUndefined();
  });

  it('freezes the Codex home on first fork and preserves it after bot edits', () => {
    const ds = makeSourceDs({ cliId: 'codex', agentFrozen: false, cliConfigDir: undefined });
    expect(sessionAgentConfig(ds, { cliId: 'codex', cliConfigDir: '~/.codex-a' }).cliConfigDir).toBe('~/.codex-a');
    expect(sessionAgentConfig(ds, { cliId: 'codex', cliConfigDir: '~/.codex-b' }).cliConfigDir).toBe('~/.codex-a');
  });

  it('uses the profile home frozen at creation when bot config changes before first fork', () => {
    const ds = makeSourceDs({ cliId: 'codex', agentFrozen: false, cliConfigDir: undefined,
      codexProfile: 'selected', codexProfileHome: '/old-home' });
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', cliConfigDir: '/new-home' });
    expect(cfg.cliConfigDir).toBe('/old-home');
    expect(cfg.codexProfileHome).toBe('/old-home');
  });

  it.each([false, true])('preserves an existing instance home during first launch (profile=%s)', withProfile => {
    const binding = { version: 1 as const, source: 'legacy' as const, instanceId: null,
      cliId: 'codex' as const, codexHome: '/old-home', authMode: 'global' as const };
    const ds = makeSourceDs({ cliId: 'codex', agentFrozen: false, cliInstanceBinding: binding,
      ...(withProfile ? { codexProfile: 'selected', codexProfileHome: '/old-home' } : {}) });
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', cliConfigDir: '/new-home' });
    expect(cfg.cliConfigDir).toBeUndefined();
    expect(ds.session.cliInstanceBinding).toEqual(binding);
    expect(cfg.codexProfileHome).toBe(withProfile ? '/old-home' : undefined);
    expect(sessionAgentConfig(ds, { cliId: 'codex', cliConfigDir: '/another-home' }).cliConfigDir).toBeUndefined();
  });

  it('does not hand the bot profile to a per-session /cli selection', () => {
    const ds = makeSourceDs({
      cliId: undefined,
      cliSessionId: undefined,
      agentFrozen: false,
      model: undefined,
      cliLaunchSnapshot: {
        version: 1, state: 'pending', entryId: 'claude-code', cliId: 'claude-code', cliRuntime: null,
        cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
      } as any,
    });
    const cfg = sessionAgentConfig(ds, { cliId: 'claude-code', cliConfigDir: '~/.claude-api' });
    expect(cfg.cliConfigDir).toBeUndefined();
    expect(ds.session.cliConfigDir).toBeUndefined();
  });
});
