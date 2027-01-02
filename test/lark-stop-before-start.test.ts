/**
 * Behavioral tests for stopping a pending Feishu/Lark request before the CLI
 * worker starts (auto-worktree preparation and pending-repo commit awaits).
 *
 * Uses controllable deferred promises (no wall-clock sleeps) and real
 * `runAutoWorktreeCommit`, `commitRepoSelection`, `handleCardAction`,
 * `noteCardStopBeforeAdmission`, `handleCommand`, `restorePendingRepoRuntime`,
 * and `TurnReplyCardStore`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deferred } from './helpers/feedback-deferred.js';

function rejectableDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => undefined),
  deleteMessage: vi.fn(async () => true),
  replyMessage: vi.fn(async () => 'om_reply'),
  sendMessage: vi.fn(async () => 'om_msg'),
  sendUserMessage: vi.fn(async () => 'om_user_msg'),
  sendEphemeralCard: vi.fn(async () => 'om_eph'),
  getMessageDetail: vi.fn(),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'cli_app_stop_pre',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      replyCardMode: 'unified',
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
    },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getBotClient: vi.fn(),
  normalizeCostDisplay: vi.fn(() => 'off'),
  normalizeUsageDisplay: vi.fn(() => 'off'),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions-stop-pre' },
    daemon: { backendType: 'hc', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const maybeCreateDefaultWorktreeMock = vi.fn();
vi.mock('../src/services/default-worktree.js', () => ({
  AutoWorktreeFailClosedError: class AutoWorktreeFailClosedError extends Error {
    reason: string;
    stage: string;
    cause: string;
    reasonCode: string;
    stderrSummary?: string;
    constructor(reason: string, opts?: { stage?: string; cause?: string; reasonCode?: string; stderrSummary?: string }) {
      super(reason);
      this.reason = reason;
      this.stage = opts?.stage ?? 'worktree_add';
      this.cause = opts?.cause ?? 'sandbox';
      this.reasonCode = opts?.reasonCode ?? 'git_failed';
      this.stderrSummary = opts?.stderrSummary;
    }
  },
  maybeCreateDefaultWorktree: (...args: any[]) => maybeCreateDefaultWorktreeMock(...args),
  botAutoWorktreeEnabled: vi.fn(() => true),
}));

const forkWorkerMock = vi.fn(() => true);
const promoteQueuedActivationTailMock = vi.fn();
const interruptCodexAppTurnMock = vi.fn(async () => 'stale_turn');
const stopActiveWorkerTurnMock = vi.fn(async () => ({ outcome: 'no_active_turn' }));
const sendWorkerSessionInputMock = vi.fn();
const isSessionTransferringMock = vi.fn(() => false);
const getAvailableBotsMock = vi.fn(async () => []);
const rememberLastCliInputMock = vi.fn();

vi.mock('../src/core/worker-pool.js', async () => {
  const { supportsIdleAutoCompact } = await vi.importActual<typeof import('../src/core/idle-auto-compact.js')>('../src/core/idle-auto-compact.js');
  const { supportsKimiCacheExpiryAutoCompact } = await vi.importActual<typeof import('../src/core/kimi-cache-expiry.js')>('../src/core/kimi-cache-expiry.js');
  return {
    sessionSupportsKimiCacheExpiryAutoCompact: (ds: any) => supportsKimiCacheExpiryAutoCompact({
      cliId: ds.session.cliId ?? 'claude-code',
      backendType: ds.initConfig?.backendType ?? ds.session.backendType,
      adopted: !!ds.adoptedFrom || !!ds.session.adoptedFrom,
      headless: !!ds.session.headless,
      vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
    }),
    sendKimiCacheExpiryAutoCompactSetting: vi.fn(() => true),
    sessionSupportsIdleAutoCompact: (ds: any) => supportsIdleAutoCompact({
      cliId: ds.session.cliId ?? 'claude-code',
      backendType: ds.initConfig?.backendType ?? ds.session.backendType,
      codexRpcInput: ds.initConfig?.codexRpcInput === true,
      adopted: !!ds.adoptedFrom || !!ds.session.adoptedFrom,
      headless: !!ds.session.headless,
      vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
    }),
    forkWorker: (...args: any[]) => forkWorkerMock(...args),
    promoteQueuedActivationTail: (...args: any[]) => promoteQueuedActivationTailMock(...args),
    canPrepareQueuedActivationTailTurn: vi.fn(() => true),
    sendWorkerInput: vi.fn(() => true),
    sendWorkerSessionInput: (...args: any[]) => sendWorkerSessionInputMock(...args),
    stopActiveWorkerTurn: (...args: any[]) => stopActiveWorkerTurnMock(...args),
    interruptCodexAppTurn: (...args: any[]) => interruptCodexAppTurnMock(...args),
    codexAppStopCardTarget: vi.fn(() => undefined),
    cancelQueuedWorkerTurn: vi.fn(async () => 'not_found'),
    killWorker: vi.fn(),
    suspendWorker: vi.fn(),
    forkAdoptWorker: vi.fn(),
    adoptSandboxBlocked: vi.fn(() => false),
    getCurrentCliVersion: vi.fn(() => '1.0.0'),
    postFreshStreamingCard: vi.fn(async () => true),
    postPrivateSnapshotCard: vi.fn(async () => true),
    closeSession: vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false })),
    teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
    scheduleCardPatch: vi.fn(),
    scheduleActiveRuntimePatch: vi.fn(),
    scheduleStreamingCardTitlePatch: vi.fn(),
    parkStreamCard: vi.fn(),
    clearUsageLimitState: vi.fn(),
    cardUsageLimit: vi.fn(() => undefined),
    cachedStreamingCardStatus: vi.fn(() => 'idle'),
    cachedStreamCardLabel: vi.fn(() => undefined),
    streamingCardPresentationImageKey: vi.fn(() => undefined),
    writableTerminalLinkFor: vi.fn(() => undefined),
    workerHasInitialized: vi.fn(() => false),
    sessionSupportsWebTerminal: vi.fn(() => true),
    readableTerminalUrlFor: vi.fn(() => undefined),
    liveReadableTerminalUrlFor: vi.fn(() => undefined),
    resolvePrivateCardAudience: vi.fn(() => []),
    deliverWriteLinkCard: vi.fn(),
    deliverEphemeralOrReply: vi.fn(),
    deliverWritableTerminalCardTo: vi.fn(),
    CARD_POSTING_SENTINEL: '__posting__',
    requestSessionRestart: vi.fn(),
    isSessionRestartInFlight: vi.fn(() => false),
    isSessionEffortChangeInFlight: vi.fn(() => false),
    isSessionTransferring: (...args: any[]) => isSessionTransferringMock(...args),
    sessionAcceptsDirectCommand: vi.fn(() => true),
    liveSessionAtTurnBoundary: vi.fn(() => true),
    streamingCardCommandButtonsFor: vi.fn(() => undefined),
    scheduleClaudeAdvisorNoteRefresh: vi.fn(),
    claudeAdvisorControl: vi.fn(() => undefined),
    setSessionClaudeAdvisor: vi.fn(() => 'saved'),
    storedSessionCliDisplayName: vi.fn(() => 'Claude Code'),
    getDaemonStreamingCardUsageSnapshot: vi.fn(() => undefined),
    withActiveSessionKeyLock: vi.fn(async (_map: any, _key: string, action: () => any) => action()),
    buildStreamingCardJson: vi.fn(() => '{"elements":[]}'),
    substituteCardControlFor: vi.fn(() => undefined),
    silentIdleCardFlag: vi.fn(() => false),
    idleCardLabel: vi.fn(() => undefined),
    streamCardLabel: vi.fn(() => undefined),
    dshRuntimeForSession: vi.fn(() => undefined),
    freezeSessionSandboxDecision: vi.fn(),
    recordTurnExplicitMention: vi.fn(),
    writeSessionModelPin: vi.fn(),
    rollbackSessionModelPin: vi.fn(),
    updateCodexAppEffort: vi.fn(),
    updateCodexCliEffort: vi.fn(),
    updateQoderConfig: vi.fn(),
    updateQoderEffort: vi.fn(),
    updateQoderMode: vi.fn(),
    updateOnlyLoopsEffort: vi.fn(),
    updateOnlyLoopsRuntimeConfig: vi.fn(),
    updateAtomcodeEffort: vi.fn(),
    updateAtomcodeRuntimeConfig: vi.fn(),
    getCodexAppBtwWorker: vi.fn(),
    sendCodexAppBtw: vi.fn(),
    resumeProbeEnvForSession: vi.fn(),
    sessionEffectiveEnvForSession: vi.fn(),
    isResumeRecoveryPlaceholder: vi.fn(() => false),
    forkClosedSession: vi.fn(),
    sessionReasoningControl: vi.fn(() => undefined),
    topicReasoningControl: vi.fn(() => undefined),
    setTopicReasoningEffort: vi.fn(() => 'saved'),
    setSessionReasoningEffort: vi.fn(() => 'saved'),
    canSaveClaudeSessionSettings: vi.fn(() => false),
    sessionUsesClaudeCode: vi.fn(() => true),
    supportsClaudeSessionSettings: vi.fn(() => false),
    displayableStreamingCardImageKey: vi.fn(() => undefined),
    canExpectFreshStreamingScreenshot: vi.fn(() => false),
    restoreStreamingCardIdentityFromProof: vi.fn(),
  };
});

vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn((ds: any) => ds?.workingDir ?? '/repos/alpha'),
  buildNewTopicCliInput: vi.fn((prompt: string) => ({ content: `<opening>${prompt}</opening>` })),
  getAvailableBots: (...args: any[]) => getAvailableBotsMock(...args),
  persistStreamCardState: vi.fn(),
  resumeSession: vi.fn(),
  rememberLastCliInput: (...args: any[]) => rememberLastCliInputMock(...args),
  ensureSessionWhiteboard: vi.fn(),
  scanProjectsForBot: vi.fn(() => []),
  getProjectScanDirs: vi.fn(() => []),
  listActiveSessionsForChat: vi.fn(() => []),
  listActiveSessionsForBot: vi.fn(() => []),
}));

const canOperateMock = vi.fn(() => true);
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: (...args: any[]) => canOperateMock(...args),
  canRunDaemonCommand: (...args: any[]) => canOperateMock(...args),
  canTalk: vi.fn(() => true),
  isKnownPeerBot: vi.fn(() => false),
}));

vi.mock('../src/core/session-activity.js', () => ({
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/local-cli-opener.js', () => ({
  isLocalCliOpenCapable: vi.fn(() => false),
  isLocalCliOpenConfigured: vi.fn(() => false),
  isLocalCliOpenReady: vi.fn(() => false),
  isLocalCliOpenEnabled: vi.fn(() => false),
  localCliOpenMode: vi.fn(),
  openLocalCliInIterm: vi.fn(),
  preflightLocalCliOpen: vi.fn(() => ({ ok: false })),
}));

vi.mock('../src/global-config.js', () => {
  const mock = { readGlobalConfig: vi.fn(() => ({})) };
  return { ...mock, readGlobalConfigBestEffort: () => mock.readGlobalConfig() };
});

import {
  commitRepoSelection,
  handleCardAction,
  noteCardStopBeforeAdmission,
  runAutoWorktreeCommit,
} from '../src/im/lark/card-handler.js';
import { handleCommand } from '../src/core/command-handler.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import { updateTurnReplyPreparationStage } from '../src/core/turn-reply-card.js';
import { markPendingOpeningStopBeforeAdmission } from '../src/core/pending-opening-stop.js';
import { restorePendingRepoRuntime } from '../src/core/pending-repo-journal.js';
import { AutoWorktreeFailClosedError } from '../src/services/default-worktree.js';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import * as client from '../src/im/lark/client.js';
import * as sessionStore from '../src/services/session-store.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { LarkMessage, Session } from '../src/types.js';

const APP_ID = 'cli_app_stop_pre';
const CHAT_ID = 'oc_topic_chat';
const ROOT_ID = 'om_topic_root';
const OWNER = 'ou_owner';

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-stop-before-start-'));
  tempDirs.push(dir);
  config.session.dataDir = dir;
  return dir;
}

function makePendingDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  const turnId = dsOverrides.pendingTurnId ?? 'om_turn_1';
  const session: Session = {
    sessionId: 'sess-stop-before-start',
    chatId: CHAT_ID,
    rootMessageId: ROOT_ID,
    title: 'fix failing build',
    status: 'active',
    createdAt: new Date().toISOString(),
    scope: 'thread',
    chatType: 'group',
    larkAppId: APP_ID,
    ownerOpenId: OWNER,
    workingDir: '/repos/alpha',
    cliId: 'claude-code',
    queued: true,
    queuedPrompt: 'fix failing build',
    pendingRepoSetup: {
      mode: 'auto_worktree',
      linkRefMode: 'disabled',
      prompt: 'fix failing build',
      turnId,
      baseDir: '/repos/alpha',
    },
    ...sessionOverrides,
  } as Session;
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    pendingRepo: true,
    pendingPrompt: 'fix failing build',
    pendingTurnId: turnId,
    workingDir: '/repos/alpha',
    ownerOpenId: OWNER,
    ...dsOverrides,
  } as DaemonSession;
}

function makeDeps(ds: DaemonSession, extras: Record<string, any> = {}) {
  const activeSessions = new Map<string, DaemonSession>([
    [sessionKey(ROOT_ID, APP_ID), ds],
  ]);
  const sessionReply = vi.fn(async () => 'om_reply_msg');
  return {
    activeSessions,
    sessionReply,
    lastRepoScan: new Map(),
    ...extras,
  } as any;
}

function makeLarkMsg(content: string, messageId = 'om_stop_cmd', senderId = OWNER): LarkMessage {
  return {
    messageId,
    chatId: CHAT_ID,
    chatType: 'group',
    rootId: ROOT_ID,
    parentId: ROOT_ID,
    senderId,
    senderType: 'user',
    msgType: 'text',
    content,
    createTime: String(Date.now()),
  };
}

function extractStopButtonValue(cardJson: string): Record<string, any> | undefined {
  const parsed = JSON.parse(cardJson);
  const stack: any[] = [parsed];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.tag === 'button' && Array.isArray(node.behaviors)) {
      const cb = node.behaviors.find((b: any) => b?.type === 'callback' && b?.value?.action === 'stop_turn');
      if (cb) return cb.value;
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) stack.push(...val);
      else if (val && typeof val === 'object') stack.push(val);
    }
  }
  return undefined;
}

/** Dynamic imports and preparation-card publication can exceed Bun's default
 * one-second wait on a loaded shard. Wait for the actual start with a bounded
 * budget; every post-failure behavior assertion below remains immediate. */
async function waitForWorktreePreparationStart(): Promise<void> {
  await vi.waitFor(() => expect(maybeCreateDefaultWorktreeMock).toHaveBeenCalledTimes(1), { timeout: 5000 });
  await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1), { timeout: 5000 });
}

function installTailPromoter(): void {
  promoteQueuedActivationTailMock.mockImplementation((target: DaemonSession) => {
    const head = target.session.queuedActivationTail?.shift();
    if (!head) return false;
    if ((target.session.queuedActivationTail?.length ?? 0) === 0) {
      target.session.queuedActivationTail = undefined;
    }
    target.session.queued = false;
    target.session.queuedActivationPending = true;
    target.session.queuedActivationInput = head.cliInput;
    target.session.queuedActivationTurnId = head.turnId;
    return true;
  });
}

beforeEach(() => {
  makeTempDataDir();
  vi.clearAllMocks();
  maybeCreateDefaultWorktreeMock.mockReset();
  forkWorkerMock.mockReset().mockReturnValue(true);
  promoteQueuedActivationTailMock.mockReset();
  getAvailableBotsMock.mockReset().mockResolvedValue([]);
  canOperateMock.mockReset().mockReturnValue(true);
  isSessionTransferringMock.mockReset().mockReturnValue(false);
  vi.mocked(sessionStore.updateSession).mockReset().mockImplementation(() => undefined as any);
  vi.mocked(client.replyMessage).mockReset().mockResolvedValue('om_prep_card_1');
  vi.mocked(client.updateMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(client.deleteMessage).mockReset().mockResolvedValue(true);
  vi.mocked(getBot).mockReset().mockReturnValue({
    config: {
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      replyCardMode: 'unified',
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
    },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  } as any);
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Feishu stop-before-start during pre-worker preparation', () => {
  it('cancels the pending opening when user clicks the clickable Stop button on the worktree_preparing card', async () => {
    const ds = makePendingDs({ pendingTurnId: 'om_turn_1' });
    const deps = makeDeps(ds);
    const wtGate = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate.promise);

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });

    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    const postedCardJson = vi.mocked(client.replyMessage).mock.calls[0]![2] as string;
    const stopValue = extractStopButtonValue(postedCardJson);
    expect(stopValue).toBeDefined();
    expect(stopValue?.action).toBe('stop_turn');
    expect(stopValue?.reply_card_turn_id).toBe('om_turn_1');

    const cardResult = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: stopValue },
      context: { open_message_id: 'om_prep_card_1' },
    }, deps, APP_ID);

    expect(cardResult?.toast?.type).toBe('success');

    const store = new TurnReplyCardStore(config.session.dataDir);
    const cardRecord = store.read({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_1',
    });
    expect(cardRecord?.phase).toBe('cancelled');
    expect(cardRecord?.stage).toBeUndefined();
    const patchedCardJson = vi.mocked(client.updateMessage).mock.calls.at(-1)?.[2] as string;
    expect(extractStopButtonValue(patchedCardJson)).toBeUndefined();

    wtGate.resolve({ dir: '/worktrees/wt-1' });
    await run;

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(rememberLastCliInputMock).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(false);
    expect(ds.worktreeCreating).toBe(false);
    expect(ds.workingDir).toBe('/worktrees/wt-1');
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(ds.session.cancelledActivationTurnIds).toContain('om_turn_1');
  });

  it('keeps normal uncancelled auto-worktree startup and intentional bare empty-start unchanged', async () => {
    // 1) Normal uncancelled opening forks M1 normally
    const ds = makePendingDs({ pendingTurnId: 'om_turn_normal' });
    const deps = makeDeps(ds);
    const wtGate = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate.promise);

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });

    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    wtGate.resolve({ dir: '/worktrees/wt-normal' });
    await run;

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, openingInput, openingOpts] = forkWorkerMock.mock.calls[0] as any[];
    expect(openingInput?.content).toContain('fix failing build');
    expect(openingOpts?.turnId).toBe('om_turn_normal');
    expect(rememberLastCliInputMock).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe('/worktrees/wt-normal');

    // 2) Intentional bare `/t /repo wt X` (no buffered opening, no stop) still forks idle
    vi.clearAllMocks();
    forkWorkerMock.mockReturnValue(true);
    getAvailableBotsMock.mockResolvedValue([]);
    const bareDs = makePendingDs({
      pendingPrompt: '',
      pendingTurnId: undefined,
      sessionOverrides: {
        sessionId: 'sess-bare-wt',
        queuedPrompt: '',
        pendingRepoSetup: {
          mode: 'auto_worktree',
          linkRefMode: 'disabled',
          prompt: '',
          baseDir: '/repos/alpha',
        },
      },
    });
    const bareDeps = makeDeps(bareDs);
    const bareWtGate = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(bareWtGate.promise);

    const bareRun = runAutoWorktreeCommit({
      ds: bareDs,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: '',
      prompt: '',
      operatorOpenId: OWNER,
      activeSessions: bareDeps.activeSessions,
      notify: vi.fn(),
    });
    await vi.waitFor(() => expect(maybeCreateDefaultWorktreeMock).toHaveBeenCalledTimes(1));
    bareWtGate.resolve({ dir: '/worktrees/wt-bare' });
    await bareRun;

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock.mock.calls[0]?.[1]).toBe('');
    expect(bareDs.session.initialUserTurnPending).toBe(true);
    expect(bareDs.workingDir).toBe('/worktrees/wt-bare');
  });

  it('cancels the pending opening when user sends /stop during worktree_preparing (claude-code unified and codex-app legacy)', async () => {
    for (const cliId of ['claude-code', 'codex-app'] as const) {
      vi.clearAllMocks();
      forkWorkerMock.mockReturnValue(true);
      getAvailableBotsMock.mockResolvedValue([]);
      vi.mocked(client.replyMessage).mockResolvedValue(`om_prep_card_${cliId}`);
      vi.mocked(client.updateMessage).mockResolvedValue(undefined);
      vi.mocked(getBot).mockReturnValue({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId,
          replyCardMode: 'unified',
          defaultWorkingDir: '/repos/alpha',
          defaultWorkingDirAutoWorktree: true,
        },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      } as any);

      const ds = makePendingDs({
        pendingTurnId: `om_turn_${cliId}`,
        sessionOverrides: { sessionId: `sess-${cliId}`, cliId },
      });
      const deps = makeDeps(ds);
      const wtGate = deferred<{ dir: string }>();
      maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate.promise);

      const run = runAutoWorktreeCommit({
        ds,
        anchor: ROOT_ID,
        larkAppId: APP_ID,
        baseDir: '/repos/alpha',
        title: 'fix failing build',
        prompt: 'fix failing build',
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        notify: vi.fn(),
      });

      if (cliId === 'claude-code') {
        await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
      } else {
        // codex-app does not use unified preparation cards; wait on real worktree creation start
        await vi.waitFor(() => expect(maybeCreateDefaultWorktreeMock).toHaveBeenCalledTimes(1));
        expect(client.replyMessage).not.toHaveBeenCalled();
      }

      await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', `om_stop_${cliId}`), deps, APP_ID);

      expect(deps.sessionReply).toHaveBeenCalledTimes(1);
      expect(interruptCodexAppTurnMock).not.toHaveBeenCalled();
      if (cliId === 'codex-app') {
        // existingOnly: true must not mint a stray cancelled unified card in legacy mode
        expect(client.replyMessage).not.toHaveBeenCalled();
      } else {
        const store = new TurnReplyCardStore(config.session.dataDir);
        expect(store.read({
          larkAppId: APP_ID,
          sessionId: ds.session.sessionId,
          turnId: `om_turn_${cliId}`,
        })?.phase).toBe('cancelled');
      }

      wtGate.resolve({ dir: `/worktrees/wt-${cliId}` });
      await run;

      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
      expect(ds.workingDir).toBe(`/worktrees/wt-${cliId}`);
      expect(ds.session.initialUserTurnPending).toBe(true);
    }
  });

  it('cancels a pending opening via pre-admission stop_turn while commitRepoSelection awaits getAvailableBots', async () => {
    const ds = makePendingDs({ pendingTurnId: 'om_turn_commit' });
    const deps = makeDeps(ds);
    const store = new TurnReplyCardStore(config.session.dataDir);
    await store.prepare({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_commit',
    }, { mode: 'unified', chatId: CHAT_ID, rootId: ROOT_ID });
    await updateTurnReplyPreparationStage(ds, 'om_turn_commit', 'session_starting', ROOT_ID);

    const botsGate = deferred<any[]>();
    getAvailableBotsMock.mockReturnValueOnce(botsGate.promise);

    const commit = commitRepoSelection(
      {
        ds,
        rootId: ROOT_ID,
        larkAppId: APP_ID,
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        sessionReply: deps.sessionReply,
      },
      '/worktrees/wt-commit',
      'wt-commit',
      { suppressConfirmReply: true },
    );

    await vi.waitFor(() => expect(getAvailableBotsMock).toHaveBeenCalledTimes(1));
    expect(ds.pendingRepoCommitInFlight).toBe(true);

    const stopEvent = {
      operator: { open_id: OWNER },
      action: {
        value: {
          action: 'stop_turn',
          session_id: ds.session.sessionId,
          root_id: ROOT_ID,
          lark_app_id: APP_ID,
          chat_id: CHAT_ID,
          reply_card_turn_id: 'om_turn_commit',
        },
      },
      context: { open_message_id: 'om_prep_card_1' },
    };

    expect(noteCardStopBeforeAdmission(stopEvent, deps.activeSessions, APP_ID)).toBe(true);
    const stopClickPromise = withBotTurnAdmission(APP_ID, () => handleCardAction(stopEvent, deps, APP_ID));

    botsGate.resolve([]);
    const [commitResult, stopResult] = await Promise.all([commit, stopClickPromise]);

    expect(commitResult).toBe(false);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(rememberLastCliInputMock).not.toHaveBeenCalled();
    expect(stopResult?.toast?.type).toBe('success');
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe('/worktrees/wt-commit');
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(store.read({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_commit',
    })?.phase).toBe('cancelled');
  });

  it('cancels during prepareTurn, promotes User B tail, and lets the blocked stop_turn click finish without interrupting User B', async () => {
    installTailPromoter();
    const ds = makePendingDs({
      pendingTurnId: 'om_turn_prepare',
      sessionOverrides: {
        queuedActivationTail: [{
          id: 'tail-b',
          order: 1,
          turnId: 'om_turn_user_b',
          userPrompt: 'User B queued request',
          enqueuedAt: Date.now(),
          cliInput: { content: '<followup>User B queued request</followup>' },
        }] as any,
      },
    });
    const deps = makeDeps(ds);
    const store = new TurnReplyCardStore(config.session.dataDir);
    await store.prepare({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_prepare',
    }, { mode: 'unified', chatId: CHAT_ID, rootId: ROOT_ID });
    await updateTurnReplyPreparationStage(ds, 'om_turn_prepare', 'session_starting', ROOT_ID);

    const prepareGate = deferred<void>();
    const prepareTurn = vi.fn((_ds: DaemonSession, turnId: string) => {
      if (turnId === 'om_turn_prepare') return prepareGate.promise;
      return Promise.resolve();
    });

    // When commitRepoSelection forks User B's promoted turn, simulate a live worker attached to ds.
    forkWorkerMock.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const commit = commitRepoSelection(
      {
        ds,
        rootId: ROOT_ID,
        larkAppId: APP_ID,
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        sessionReply: deps.sessionReply,
        prepareTurn,
      },
      '/worktrees/wt-prepare',
      'wt-prepare',
      { suppressConfirmReply: true },
    );

    await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledWith(ds, 'om_turn_prepare'));

    const stopEvent = {
      operator: { open_id: OWNER },
      action: {
        value: {
          action: 'stop_turn',
          session_id: ds.session.sessionId,
          root_id: ROOT_ID,
          lark_app_id: APP_ID,
          chat_id: CHAT_ID,
          reply_card_turn_id: 'om_turn_prepare',
        },
      },
      context: { open_message_id: 'om_prep_card_1' },
    };
    expect(noteCardStopBeforeAdmission(stopEvent, deps.activeSessions, APP_ID)).toBe(true);
    const stopClickPromise = withBotTurnAdmission(APP_ID, () => handleCardAction(stopEvent, deps, APP_ID));

    prepareGate.resolve();
    const [commitResult, stopResult] = await Promise.all([commit, stopClickPromise]);

    expect(commitResult).toBe(true);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, forkedInput, forkedOpts] = forkWorkerMock.mock.calls[0] as any[];
    expect(forkedOpts?.turnId).toBe('om_turn_user_b');
    expect(forkedInput?.content).toContain('User B queued request');
    expect(rememberLastCliInputMock).not.toHaveBeenCalled();

    // Waking stop_turn click gets confirmation for M1 and MUST NOT send ^C or interrupt M2!
    expect(stopResult?.toast?.type).toBe('success');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
    expect(stopActiveWorkerTurnMock).not.toHaveBeenCalled();
    expect(ds.worker).not.toBeNull();
  });

  it('cancels a pending opening via pre-admission /stop during /repo 1 (forkPendingCli) without poisoning lastCliInput or interrupting promoted tail', async () => {
    installTailPromoter();
    const ds = makePendingDs({
      pendingTurnId: 'om_turn_repo_cmd',
      repoCardMessageId: 'om_repo_picker_card',
      sessionOverrides: {
        pendingRepoSetup: {
          mode: 'picker',
          linkRefMode: 'disabled',
          prompt: 'fix failing build',
          turnId: 'om_turn_repo_cmd',
          repoCardMessageId: 'om_repo_picker_card',
        },
        queuedActivationTail: [{
          id: 'tail-repo-b',
          order: 1,
          turnId: 'om_turn_repo_b',
          userPrompt: 'User B queued behind picker',
          enqueuedAt: Date.now(),
          cliInput: { content: '<followup>User B queued behind picker</followup>' },
        }] as any,
      },
    });
    const realRepoDir = mkdtempSync(join(tmpdir(), 'botmux-stop-repo-'));
    tempDirs.push(realRepoDir);
    const deps = makeDeps(ds);

    const botsGate = deferred<any[]>();
    getAvailableBotsMock.mockReturnValueOnce(botsGate.promise);
    forkWorkerMock.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const repoCmd = handleCommand('/repo', ROOT_ID, makeLarkMsg(`/repo ${realRepoDir}`, 'om_repo_cmd'), deps, APP_ID);
    await vi.waitFor(() => expect(getAvailableBotsMock).toHaveBeenCalledTimes(1));
    expect(ds.pendingRepoCommitInFlight).toBe(true);

    // Simulate pre-admission /stop arriving while /repo 1 holds withBotTurnMutation
    expect(markPendingOpeningStopBeforeAdmission(ds, {
      effectiveCliId: 'claude-code',
      isRemoteRunner: false,
      isRemoteCli: false,
      isRemoteBackend: false,
      isSessionTransferring: false,
      cancelledByMessageId: 'om_stop_repo_cmd',
    })).toBe(true);

    const stopCmd = withBotTurnAdmission(APP_ID, () =>
      handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_repo_cmd'), deps, APP_ID),
    );

    botsGate.resolve([]);
    await Promise.all([repoCmd, stopCmd]);

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, forkedInput, forkedOpts] = forkWorkerMock.mock.calls[0] as any[];
    expect(forkedOpts?.turnId).toBe('om_turn_repo_b');
    expect(forkedInput?.content).toContain('User B queued behind picker');
    expect(rememberLastCliInputMock).not.toHaveBeenCalled();
    expect(client.deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_repo_picker_card');
    // Waking /stop consumed its receipt and did NOT send ^C to User B's live worker
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
    expect(stopActiveWorkerTurnMock).not.toHaveBeenCalled();
    expect(ds.pendingRepoCommitInFlight).toBe(false);
  });

  it('keeps duplicate pre-admission /stop messages idempotent for the cancelled opening', async () => {
    installTailPromoter();
    const ds = makePendingDs({
      pendingTurnId: 'om_turn_repo_dup',
      sessionOverrides: {
        pendingRepoSetup: {
          mode: 'picker', linkRefMode: 'disabled', prompt: 'fix failing build', turnId: 'om_turn_repo_dup',
        },
        queuedActivationTail: [{
          id: 'tail-repo-dup-b', order: 1, turnId: 'om_turn_repo_dup_b',
          userPrompt: 'User B queued behind picker', enqueuedAt: Date.now(),
          cliInput: { content: '<followup>User B queued behind picker</followup>' },
        }] as any,
      },
    });
    const realRepoDir = mkdtempSync(join(tmpdir(), 'botmux-stop-repo-dup-'));
    tempDirs.push(realRepoDir);
    const deps = makeDeps(ds);
    const botsGate = deferred<any[]>();
    getAvailableBotsMock.mockReturnValueOnce(botsGate.promise);
    forkWorkerMock.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const repoCmd = handleCommand('/repo', ROOT_ID, makeLarkMsg(`/repo ${realRepoDir}`, 'om_repo_dup_cmd'), deps, APP_ID);
    await vi.waitFor(() => expect(getAvailableBotsMock).toHaveBeenCalledTimes(1));
    const eligibility = {
      effectiveCliId: 'claude-code', isRemoteRunner: false, isRemoteCli: false,
      isRemoteBackend: false, isSessionTransferring: false,
    };
    expect(markPendingOpeningStopBeforeAdmission(ds, {
      ...eligibility, cancelledByMessageId: 'om_stop_repo_dup_1',
    })).toBe(true);
    expect(markPendingOpeningStopBeforeAdmission(ds, {
      ...eligibility, cancelledByMessageId: 'om_stop_repo_dup_2',
    })).toBe(true);
    expect(ds.pendingOpeningStop?.cancelledByMessageIds).toEqual([
      'om_stop_repo_dup_1', 'om_stop_repo_dup_2',
    ]);
    const stop1 = withBotTurnAdmission(APP_ID, () =>
      handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_repo_dup_1'), deps, APP_ID));
    const stop2 = withBotTurnAdmission(APP_ID, () =>
      handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_repo_dup_2'), deps, APP_ID));

    botsGate.resolve([]);
    await Promise.all([repoCmd, stop1, stop2]);

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock.mock.calls[0]?.[2]?.turnId).toBe('om_turn_repo_dup_b');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
    expect(stopActiveWorkerTurnMock).not.toHaveBeenCalled();
    expect(ds.pendingOpeningStopReceipt).toBeUndefined();
  });

  it('lets a new stop during promoted-tail preparation interrupt only that promoted turn', async () => {
    const ds = makePendingDs({
      pendingPrompt: undefined,
      pendingTurnId: undefined,
      pendingOpeningStop: { turnId: 'om_turn_original_cancelled', committed: true },
      sessionOverrides: {
        queuedPrompt: undefined,
        pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
        cancelledActivationTurnIds: ['om_turn_original_cancelled'],
        queuedActivationTail: [{
          id: 'tail-prepare-stop', order: 1, turnId: 'om_turn_tail_prepare_stop',
          userPrompt: 'User B promoted request', enqueuedAt: Date.now(),
          cliInput: { content: '<followup>User B promoted request</followup>' },
        }] as any,
      },
    });
    const deps = makeDeps(ds);
    const prepareGate = deferred<void>();
    const prepareTurn = vi.fn(() => prepareGate.promise);
    promoteQueuedActivationTailMock.mockImplementation((target: DaemonSession) => {
      const head = target.session.queuedActivationTail?.shift();
      if (!head) return false;
      target.session.queuedActivationTail = undefined;
      target.session.queued = false;
      target.session.queuedActivationPending = true;
      target.session.queuedActivationInput = head.cliInput;
      target.session.queuedActivationTurnId = head.turnId;
      target.pendingPrompt = head.cliInput.content;
      target.initialStartPending = true;
      return true;
    });
    forkWorkerMock.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const commit = commitRepoSelection({
      ds, rootId: ROOT_ID, larkAppId: APP_ID, operatorOpenId: OWNER,
      activeSessions: deps.activeSessions, sessionReply: deps.sessionReply, prepareTurn,
    }, '/worktrees/wt-tail-prepare-stop', 'wt-tail-prepare-stop', { suppressConfirmReply: true });
    await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledWith(ds, 'om_turn_tail_prepare_stop'));

    // Before promotion there is no opening buffer to pre-cancel. The stop waits
    // for admission, then interrupts M2 rather than being swallowed as `unknown`.
    expect(markPendingOpeningStopBeforeAdmission(ds, {
      effectiveCliId: 'claude-code', isRemoteRunner: false, isRemoteCli: false,
      isRemoteBackend: false, isSessionTransferring: false,
      cancelledByMessageId: 'om_stop_tail_prepare',
    })).toBe(false);
    const stop = withBotTurnAdmission(APP_ID, () =>
      handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_tail_prepare'), deps, APP_ID));
    prepareGate.resolve();
    await Promise.all([commit, stop]);

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock.mock.calls[0]?.[2]?.turnId).toBe('om_turn_tail_prepare_stop');
    expect(sendWorkerSessionInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerSessionInputMock.mock.calls[0]?.[1]).toEqual({ type: 'term_action', key: 'ctrlc' });
  });

  it('retains the exact tail payload and turnId when promoted identity preparation rejects', async () => {
    const ds = makePendingDs({
      pendingPrompt: undefined,
      pendingTurnId: undefined,
      pendingOpeningStop: { turnId: 'om_turn_prepare_reject_original', committed: true },
      sessionOverrides: {
        queuedPrompt: undefined,
        pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
        cancelledActivationTurnIds: ['om_turn_prepare_reject_original'],
        queuedActivationTail: [{
          id: 'tail-prepare-reject', order: 1, turnId: 'om_turn_prepare_reject_tail',
          userPrompt: 'Exact promoted payload', enqueuedAt: Date.now(),
          cliInput: { content: '<followup>Exact promoted payload</followup>' },
        }] as any,
      },
    });
    const deps = makeDeps(ds);
    promoteQueuedActivationTailMock.mockImplementation((target: DaemonSession) => {
      const head = target.session.queuedActivationTail?.shift();
      if (!head) return false;
      target.session.queuedActivationTail = undefined;
      target.session.queued = false;
      target.session.queuedActivationPending = true;
      target.session.queuedActivationInput = head.cliInput;
      target.session.queuedActivationTurnId = head.turnId;
      target.pendingPrompt = head.cliInput.content;
      target.initialStartPending = true;
      return true;
    });
    const prepareTurn = vi.fn()
      .mockRejectedValueOnce(new Error('transient identity failure'))
      .mockResolvedValue(undefined);
    const commitDeps = {
      ds, rootId: ROOT_ID, larkAppId: APP_ID, operatorOpenId: OWNER,
      activeSessions: deps.activeSessions, sessionReply: deps.sessionReply, prepareTurn,
    };
    await expect(commitRepoSelection(
      commitDeps, '/worktrees/wt-prepare-reject', 'wt-prepare-reject', { suppressConfirmReply: true },
    )).rejects.toThrow('transient identity failure');

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(promoteQueuedActivationTailMock).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);
    expect(ds.session.pendingRepoSetup).toMatchObject({ mode: 'picker', prompt: '' });
    expect(ds.session.queuedActivationPending).toBeUndefined();
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual([
      'om_turn_prepare_reject_tail',
    ]);

    forkWorkerMock.mockReturnValue(true);
    await expect(commitRepoSelection(
      commitDeps, '/worktrees/wt-prepare-reject', 'wt-prepare-reject', { suppressConfirmReply: true },
    )).resolves.toBe(true);

    expect(prepareTurn).toHaveBeenCalledTimes(2);
    expect(prepareTurn).toHaveBeenNthCalledWith(1, ds, 'om_turn_prepare_reject_tail');
    expect(prepareTurn).toHaveBeenNthCalledWith(2, ds, 'om_turn_prepare_reject_tail');
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, retriedInput, retriedOpts] = forkWorkerMock.mock.calls[0] as any[];
    expect({ content: retriedInput?.content, turnId: retriedOpts?.turnId }).toEqual({
      content: '<followup>Exact promoted payload</followup>', turnId: 'om_turn_prepare_reject_tail',
    });
  });

  it('preserves a legitimately queued turn from another user and rejects duplicate Stop attempts', async () => {
    installTailPromoter();
    const ds = makePendingDs({
      pendingTurnId: 'om_turn_1',
      sessionOverrides: {
        queuedActivationTail: [{
          id: 'tail-1',
          order: 1,
          turnId: 'om_turn_user_b',
          userPrompt: 'User B follow-up task',
          enqueuedAt: Date.now(),
          cliInput: { content: '<followup>User B follow-up task</followup>' },
        }] as any,
      },
    });
    const deps = makeDeps(ds);
    const wtGate = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate.promise);

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });

    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    const stopValue = extractStopButtonValue(vi.mocked(client.replyMessage).mock.calls[0]![2] as string)!;

    const firstClick = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: stopValue },
      context: { open_message_id: 'om_prep_card_1' },
    }, deps, APP_ID);
    expect(firstClick?.toast?.type).toBe('success');

    // Duplicate card click and duplicate /stop must NOT cancel User B's queued turn
    const duplicateClick = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: stopValue },
      context: { open_message_id: 'om_prep_card_1' },
    }, deps, APP_ID);
    expect(duplicateClick?.toast?.type).toBe('warning');

    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_dup'), deps, APP_ID);
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_turn_user_b']);

    wtGate.resolve({ dir: '/worktrees/wt-tail' });
    await run;

    expect(promoteQueuedActivationTailMock).toHaveBeenCalledWith(ds, { send: false });
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, forkedInput, forkedOpts] = forkWorkerMock.mock.calls[0] as any[];
    expect(forkedOpts?.turnId).toBe('om_turn_user_b');
    expect(forkedInput?.content).toContain('User B follow-up task');
    expect(forkedInput?.content).not.toContain('fix failing build');
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe('/worktrees/wt-tail');
  });

  it('rejects unauthorized, stale, static-picker, transferring, and unsupported-CLI stop attempts without cancelling M1', async () => {
    // 1) Unauthorized user clicking Stop during worktree_preparing (both pre-admission and direct)
    const ds = makePendingDs({ pendingTurnId: 'om_turn_auth' });
    const deps = makeDeps(ds);
    const wtGate = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate.promise);

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });
    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    const stopValue = extractStopButtonValue(vi.mocked(client.replyMessage).mock.calls[0]![2] as string)!;

    canOperateMock.mockReturnValue(false);
    const unauthEvent = {
      operator: { open_id: 'ou_stranger' },
      action: { value: stopValue },
      context: { open_message_id: 'om_prep_card_1' },
    };
    expect(noteCardStopBeforeAdmission(unauthEvent, deps.activeSessions, APP_ID)).toBe(false);
    const unauthRes = await handleCardAction(unauthEvent, deps, APP_ID);
    expect(unauthRes?.toast?.type).not.toBe('success');
    expect(ds.pendingOpeningStop).toBeUndefined();
    expect(ds.pendingPrompt).toBe('fix failing build');

    // 2) Authorized user with mismatched turnId or wrong open_message_id
    canOperateMock.mockReturnValue(true);
    const wrongTurnEvent = {
      operator: { open_id: OWNER },
      action: { value: { ...stopValue, reply_card_turn_id: 'om_wrong_turn' } },
      context: { open_message_id: 'om_prep_card_1' },
    };
    expect(noteCardStopBeforeAdmission(wrongTurnEvent, deps.activeSessions, APP_ID)).toBe(false);
    expect((await handleCardAction(wrongTurnEvent, deps, APP_ID))?.toast?.type).toBe('warning');

    const wrongCardMsgEvent = {
      operator: { open_id: OWNER },
      action: { value: stopValue },
      context: { open_message_id: 'om_wrong_card_msg' },
    };
    expect(noteCardStopBeforeAdmission(wrongCardMsgEvent, deps.activeSessions, APP_ID)).toBe(false);
    expect((await handleCardAction(wrongCardMsgEvent, deps, APP_ID))?.toast?.type).toBe('warning');

    // M1 must still be intact and fork when worktree completes
    wtGate.resolve({ dir: '/worktrees/wt-auth' });
    await run;
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect((forkWorkerMock.mock.calls[0] as any[])[2]?.turnId).toBe('om_turn_auth');

    // 3) Static Repo Picker (neither worktreeCreating nor pendingRepoCommitInFlight)
    const pickerDs = makePendingDs({
      pendingTurnId: 'om_turn_picker',
      worktreeCreating: false,
      pendingRepoCommitInFlight: false,
      sessionOverrides: {
        sessionId: 'sess-picker',
        pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: 'keep me', turnId: 'om_turn_picker' },
      },
      pendingPrompt: 'keep me',
    });
    const pickerDeps = makeDeps(pickerDs);
    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_picker'), pickerDeps, APP_ID);
    expect(pickerDs.pendingPrompt).toBe('keep me');
    expect(pickerDs.pendingOpeningStop).toBeUndefined();

    // 4) Transferring, antigravity pendingForkSession, codexRpcInput, remote-runner, remote CLI (riff)
    const blockedCases: Array<{ label: string; ds: DaemonSession; cliId?: string; transferring?: boolean }> = [
      { label: 'transferring', ds: makePendingDs({ worktreeCreating: true }), transferring: true },
      {
        label: 'antigravity_pending_fork',
        ds: makePendingDs({
          worktreeCreating: true,
          sessionOverrides: { cliId: 'antigravity', pendingForkSession: { sourceSessionId: 's0', sourceDir: '/r' } as any },
        }),
        cliId: 'antigravity',
      },
      {
        label: 'codex_rpc_input',
        ds: makePendingDs({ worktreeCreating: true, initConfig: { codexRpcInput: true } as any }),
      },
      {
        label: 'remote_runner',
        ds: makePendingDs({ worktreeCreating: true, sessionOverrides: { cliId: 'remote-runner', backendType: 'remote-runner' as any } }),
        cliId: 'remote-runner',
      },
      {
        label: 'remote_cli_riff',
        ds: makePendingDs({ worktreeCreating: true, sessionOverrides: { cliId: 'riff' } }),
        cliId: 'riff',
      },
    ];
    for (const c of blockedCases) {
      isSessionTransferringMock.mockReturnValue(!!c.transferring);
      if (c.cliId) {
        vi.mocked(getBot).mockReturnValue({
          config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: c.cliId, replyCardMode: 'unified' },
          resolvedAllowedUsers: [],
          botName: 'testbot',
          botOpenId: 'ou_bot',
        } as any);
      }
      const cDeps = makeDeps(c.ds);
      await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', `om_stop_${c.label}`), cDeps, APP_ID);
      expect(c.ds.pendingPrompt, c.label).toBe('fix failing build');
      expect(c.ds.pendingOpeningStop, c.label).toBeUndefined();
    }
  });

  it('handles worktree failures after cancellation without overwriting the cancelled card or posting error spam', async () => {
    // 1) Fail-closed error after pre-admission (uncommitted) stop mark
    const ds1 = makePendingDs({ pendingTurnId: 'om_turn_fc' });
    const deps1 = makeDeps(ds1);
    const notify1 = vi.fn();
    const wtGate1 = rejectableDeferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate1.promise);

    const run1 = runAutoWorktreeCommit({
      ds: ds1,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps1.activeSessions,
      notify: notify1,
    });
    await waitForWorktreePreparationStart();
    const stopValue1 = extractStopButtonValue(vi.mocked(client.replyMessage).mock.calls[0]![2] as string)!;

    // Record pre-admission stop (uncommitted) right before worktree rejects fail-closed
    const stopEvent1 = {
      operator: { open_id: OWNER },
      action: { value: stopValue1 },
      context: { open_message_id: 'om_prep_card_1' },
    };
    expect(noteCardStopBeforeAdmission(stopEvent1, deps1.activeSessions, APP_ID)).toBe(true);

    wtGate1.reject(new AutoWorktreeFailClosedError('git worktree add failed'));
    await run1;

    expect(notify1).not.toHaveBeenCalled();
    expect(sessionStore.closeSession).toHaveBeenCalledWith(ds1.session.sessionId);
    expect(deps1.activeSessions.has(sessionKey(ROOT_ID, APP_ID))).toBe(false);
    const store = new TurnReplyCardStore(config.session.dataDir);
    expect(store.read({
      larkAppId: APP_ID,
      sessionId: ds1.session.sessionId,
      turnId: 'om_turn_fc',
    })?.phase).toBe('cancelled');

    // 2) Generic error after committed stop (non-forced): settles idle without error notice
    vi.clearAllMocks();
    vi.mocked(client.replyMessage).mockResolvedValue('om_prep_card_2');
    const ds2 = makePendingDs({
      pendingTurnId: 'om_turn_err',
      sessionOverrides: { sessionId: 'sess-err-nonforced' },
    });
    const deps2 = makeDeps(ds2);
    const notify2 = vi.fn();
    const wtGate2 = rejectableDeferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate2.promise);

    const run2 = runAutoWorktreeCommit({
      ds: ds2,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps2.activeSessions,
      notify: notify2,
      force: false,
    });
    await waitForWorktreePreparationStart();
    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_err'), deps2, APP_ID);

    wtGate2.reject(new Error('transient git lock'));
    await run2;

    expect(notify2).not.toHaveBeenCalled();
    expect(sessionStore.closeSession).not.toHaveBeenCalled();
    expect(ds2.pendingRepo).toBe(false);
    expect(ds2.session.initialUserTurnPending).toBe(true);
    expect(store.read({
      larkAppId: APP_ID,
      sessionId: ds2.session.sessionId,
      turnId: 'om_turn_err',
    })?.phase).toBe('cancelled');

    // 3) Generic error after committed stop (forced /tw): closes fail-closed without error notice
    vi.clearAllMocks();
    vi.mocked(client.replyMessage).mockResolvedValue('om_prep_card_3');
    const ds3 = makePendingDs({
      pendingTurnId: 'om_turn_forced_err',
      sessionOverrides: { sessionId: 'sess-err-forced' },
    });
    const deps3 = makeDeps(ds3);
    const notify3 = vi.fn();
    const wtGate3 = rejectableDeferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGate3.promise);

    const run3 = runAutoWorktreeCommit({
      ds: ds3,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: deps3.activeSessions,
      notify: notify3,
      force: true,
    });
    await waitForWorktreePreparationStart();
    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_forced_err'), deps3, APP_ID);

    wtGate3.reject(new Error('disk full'));
    await run3;

    expect(notify3).not.toHaveBeenCalled();
    expect(sessionStore.closeSession).toHaveBeenCalledWith('sess-err-forced');
    expect(deps3.activeSessions.has(sessionKey(ROOT_ID, APP_ID))).toBe(false);
  });

  it('stays fail-closed if sessionStore.updateSession throws during cancellation (half-write adversarial probe)', async () => {
    const ds = makePendingDs({
      pendingTurnId: 'om_turn_rollback',
      repoCardMessageId: 'om_repo_card_rb',
      worktreeCreating: true,
    });
    const deps = makeDeps(ds);
    const store = new TurnReplyCardStore(config.session.dataDir);
    await store.prepare({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_rollback',
    }, { mode: 'unified', chatId: CHAT_ID, rootId: ROOT_ID });
    await updateTurnReplyPreparationStage(ds, 'om_turn_rollback', 'worktree_preparing', ROOT_ID);

    // Pre-admission mark succeeds in memory; disk write throws during commit
    const stopEvent = {
      operator: { open_id: OWNER },
      action: {
        value: {
          action: 'stop_turn',
          session_id: ds.session.sessionId,
          root_id: ROOT_ID,
          lark_app_id: APP_ID,
          chat_id: CHAT_ID,
          reply_card_turn_id: 'om_turn_rollback',
        },
      },
      context: { open_message_id: 'om_prep_card_1' },
    };
    expect(noteCardStopBeforeAdmission(stopEvent, deps.activeSessions, APP_ID)).toBe(true);
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });

    const commitRes = await commitRepoSelection(
      {
        ds,
        rootId: ROOT_ID,
        larkAppId: APP_ID,
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        sessionReply: deps.sessionReply,
      },
      '/worktrees/wt-rb',
      'wt-rb',
      { suppressConfirmReply: true },
    );

    // Commit aborted fail-closed: did NOT withdraw repo card or mark the card
    // cancelled, while keeping the tombstone and stop marker so the opening
    // cannot fork and the durable write can be retried.
    expect(commitRes).toBe(false);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingOpeningStop).toMatchObject({ turnId: 'om_turn_rollback', committed: false });
    expect(ds.repoCardMessageId).toBe('om_repo_card_rb');
    expect(ds.session.cancelledActivationTurnIds).toContain('om_turn_rollback');
    expect(ds.activationCancellationPending).toBe(true);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(store.read({
      larkAppId: APP_ID,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_rollback',
    })?.phase).toBe('working');
  });

  it('survives a daemon restart mid-worktree after Stop: preserves worktree isolation without resurrecting M1 (with and without queued tail)', async () => {
    // Case A: Stopped M1 with NO tail during forced auto_worktree, then daemon crashes & restarts
    const dsNoTail = makePendingDs({
      pendingTurnId: 'om_turn_crash_a',
      sessionOverrides: {
        sessionId: 'sess-crash-no-tail',
        pendingRepoSetup: {
          mode: 'auto_worktree',
          linkRefMode: 'disabled',
          prompt: 'do not resurrect me',
          turnId: 'om_turn_crash_a',
          baseDir: '/repos/alpha',
          force: true,
        },
      },
      pendingPrompt: 'do not resurrect me',
    });
    const depsA = makeDeps(dsNoTail);
    const wtGateA1 = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGateA1.promise);

    void runAutoWorktreeCommit({
      ds: dsNoTail,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'do not resurrect me',
      prompt: 'do not resurrect me',
      operatorOpenId: OWNER,
      activeSessions: depsA.activeSessions,
      notify: vi.fn(),
      force: true,
    });
    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_crash_a'), depsA, APP_ID);

    // Simulate daemon crash & restart from persisted Session JSON alone (all in-memory flags lost)
    const persistedA: Session = structuredClone(dsNoTail.session);
    expect(persistedA.pendingRepoSetup?.mode).toBe('auto_worktree');
    expect(persistedA.pendingRepoSetup?.prompt).toBe('');
    expect(persistedA.pendingRepoSetup?.turnId).toBeUndefined();
    expect(persistedA.cancelledActivationTurnIds).toContain('om_turn_crash_a');

    const restoredA = makePendingDs({
      pendingRepo: false,
      pendingPrompt: undefined,
      pendingTurnId: undefined,
      worktreeCreating: false,
      pendingOpeningStop: undefined,
      sessionOverrides: persistedA,
    });
    expect(restorePendingRepoRuntime(restoredA)).toBe(true);
    expect(restoredA.pendingPrompt).toBe('');

    const restoredDepsA = makeDeps(restoredA);
    maybeCreateDefaultWorktreeMock.mockResolvedValueOnce({ dir: '/worktrees/wt-restored-a' });
    await runAutoWorktreeCommit({
      ds: restoredA,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: restoredA.session.pendingRepoSetup!.baseDir!,
      title: restoredA.session.title,
      prompt: restoredA.session.pendingRepoSetup!.prompt,
      operatorOpenId: OWNER,
      activeSessions: restoredDepsA.activeSessions,
      notify: vi.fn(),
      force: restoredA.session.pendingRepoSetup!.force,
    });

    // Must NOT fork M1 or a bogus empty worker; pins worktree dir and leaves session cleanly idle
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(restoredA.pendingRepo).toBe(false);
    expect(restoredA.workingDir).toBe('/worktrees/wt-restored-a');
    expect(restoredA.session.pendingRepoSetup).toBeUndefined();
    expect(restoredA.session.initialUserTurnPending).toBe(true);

    // Case B: Stopped M1 WITH queued tail M2, then daemon crashes & restarts
    vi.clearAllMocks();
    forkWorkerMock.mockReturnValue(true);
    getAvailableBotsMock.mockResolvedValue([]);
    installTailPromoter();

    const dsWithTail = makePendingDs({
      pendingTurnId: 'om_turn_crash_b',
      sessionOverrides: {
        sessionId: 'sess-crash-with-tail',
        queuedActivationTail: [{
          id: 'tail-crash-b',
          order: 1,
          turnId: 'om_turn_tail_b',
          userPrompt: 'Survive restart tail',
          enqueuedAt: Date.now(),
          cliInput: { content: '<followup>Survive restart tail</followup>' },
        }] as any,
      },
    });
    const depsB = makeDeps(dsWithTail);
    const wtGateB1 = deferred<{ dir: string }>();
    maybeCreateDefaultWorktreeMock.mockReturnValueOnce(wtGateB1.promise);

    void runAutoWorktreeCommit({
      ds: dsWithTail,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'fix failing build',
      prompt: 'fix failing build',
      operatorOpenId: OWNER,
      activeSessions: depsB.activeSessions,
      notify: vi.fn(),
    });
    await vi.waitFor(() => expect(client.replyMessage).toHaveBeenCalledTimes(1));
    await handleCommand('/stop', ROOT_ID, makeLarkMsg('/stop', 'om_stop_crash_b'), depsB, APP_ID);

    const persistedB: Session = structuredClone(dsWithTail.session);
    const restoredB = makePendingDs({
      pendingRepo: false,
      pendingPrompt: undefined,
      pendingTurnId: undefined,
      worktreeCreating: false,
      pendingOpeningStop: undefined,
      sessionOverrides: persistedB,
    });
    expect(restorePendingRepoRuntime(restoredB)).toBe(true);
    const restoredDepsB = makeDeps(restoredB);
    maybeCreateDefaultWorktreeMock.mockResolvedValueOnce({ dir: '/worktrees/wt-restored-b' });

    await runAutoWorktreeCommit({
      ds: restoredB,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: restoredB.session.pendingRepoSetup!.baseDir!,
      title: restoredB.session.title,
      prompt: restoredB.session.pendingRepoSetup!.prompt,
      operatorOpenId: OWNER,
      activeSessions: restoredDepsB.activeSessions,
      notify: vi.fn(),
    });

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, forkedInputB, forkedOptsB] = forkWorkerMock.mock.calls[0] as any[];
    expect(forkedOptsB?.turnId).toBe('om_turn_tail_b');
    expect(forkedInputB?.content).toContain('Survive restart tail');
    expect(forkedInputB?.content).not.toContain('fix failing build');
    expect(restoredB.workingDir).toBe('/worktrees/wt-restored-b');
  });
});
