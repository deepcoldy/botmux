/**
 * scheduler-silent-execute.test.ts
 *
 * Behavioral tests for executeScheduledTask's silent mode (ScheduledTask.silent):
 *  - silent thread fire: no "🕐 task started" banner / creator notice, anchor
 *    reuses task.rootMessageId, spawned session carries a turn-exact silent id and
 *    the CLI prompt is wrapped with the silent-schedule hint
 *  - loud fire keeps posting the banner (control)
 *  - explicit fresh-topic fires post their configured title and own a new anchor
 *  - silent fresh-topic fires start at a durable virtual anchor and defer the
 *    visible Lark root until the first botmux send
 *  - chat-scope fires honor the bot/chat regular-group mode for flat, shared,
 *    and independent-topic routing
 *  - live-session injection: silent id follows the queued turn even when busy
 *  - converted-topic regression: chat-scope task in a topic-converted group
 *    anchors at rootMessageId (previously clobbered by the trailing
 *    `anchor = task.chatId`) and the runtime session is promoted to thread scope
 *
 * forkWorker / lark client are stubbed (same pattern as
 * dashboard-create-session.test.ts) so the routing logic runs in isolation.
 */
// Must stay the first import: this file writes prompt contexts, deferred topic
// bindings and schedules under SESSION_DATA_DIR, so refuse to run outside the
// data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Session, ScheduledTask } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { updateSession } from '../src/services/session-store.js';
import { setScheduleAuthorityStore, updateTask } from '../src/core/scheduler.js';
import { isSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import { scheduledTaskTurnOpen } from '../src/core/scheduled-send.js';
import { sendScheduledResult } from '../src/core/schedule-result-delivery.js';
import { turnDispatchedAt } from '../src/core/turn-outcome.js';

// ── in-memory session store ──────────────────────────────────────────────
const store = new Map<string, Session>();
let sessionSeq = 0;
const findActiveThreadSessionsByChatMock = vi.fn((_chatId: string): Session[] => []);
const scheduleStoreUpdateTaskMock = vi.fn();
const scheduleStoreGetTaskMock = vi.fn();
const scheduleTasks = new Map<string, ScheduledTask>();
vi.mock('../src/services/schedule-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/schedule-store.js')>()),
  updateTask: (...a: any[]) => scheduleStoreUpdateTaskMock(...a),
  getTask: (...a: any[]) => scheduleStoreGetTaskMock(...a),
}));
vi.mock('../src/services/session-store.js', () => ({
  hasInternalTaskSessionBinding: (s: Session) => Object.hasOwn(s, 'internalTask'),
  findActiveThreadSessionsByChat: (chatId: string) => findActiveThreadSessionsByChatMock(chatId),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p'): Session => {
    const groupDefaultModels = chatType === 'p2p'
      ? undefined : (BOT.config as any).groupDefaultModels?.[chatId];
    const s: Session = {
      sessionId: `sess-${++sessionSeq}`,
      chatId, rootMessageId, title, chatType,
      cliId: (BOT.config as any).cliId,
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      // Mirrors buildNewSession's source stamp; Codex defaultTasks routing
      // only applies to ordinary-feishu/schedule sessions.
      creationSource: 'schedule',
      ...(groupDefaultModels ? { groupDefaultModels: structuredClone(groupDefaultModels) } : {}),
    };
    store.set(s.sessionId, s);
    return s;
  }),
  updateSession: vi.fn((s: Session) => { store.set(s.sessionId, s); }),
  getSession: vi.fn((id: string) => store.get(id)),
  listSessions: vi.fn(() => [...store.values()]),
  closeSession: (...a: any[]) => sessionStoreCloseMock(...a),
  updateSessionPid: vi.fn(),
}));

vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));

const sendMessageMock = vi.fn(async () => 'om_banner_123');
const checkTopicMock = vi.fn(async () => {});
const probeTopicMock = vi.fn(async () => 'available' as const);
const replyMessageMock = vi.fn(async () => 'om_reply_456');
const sendUserMessageMock = vi.fn(async (_app: string, user: string, _content: string, ..._args: unknown[]) => `om_${user}`);
const getMessageChatIdMock = vi.fn(async () => 'oc_private');
const getChatModeMock = vi.fn(async () => 'group');
const getMessageThreadIdMock = vi.fn(async () => 'omt_target_thread');
const getChatRoutingFactsMock = vi.fn(async () => ({ external: false, mode: 'group' as 'group' | 'p2p' }));
const listChatMemberOpenIdsMock = vi.fn(async (): Promise<string[]> => []);
const resolveTargetAppOpenIdMock = vi.fn(async (): Promise<any> => ({ status: 'definitive' }));
const resolveAssistantSpawnCalls: unknown[][] = [];
vi.mock('../src/core/assistant-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/assistant-spawn.js')>();
  return {
    ...actual,
    resolveAssistantSpawn: (...a: Parameters<typeof actual.resolveAssistantSpawn>) => {
      resolveAssistantSpawnCalls.push(a);
      return actual.resolveAssistantSpawn(...a);
    },
  };
});
vi.mock('../src/im/lark/client.js', () => ({
  sendMessage: (...a: any[]) => sendMessageMock(...a),
  sendUserMessage: (...a: any[]) => sendUserMessageMock(...a),
  assertMessageWriteAllowed: () => checkTopicMock(),
  probeMessageTopicAvailability: (...a: any[]) => probeTopicMock(...a),
  replyMessage: (...a: any[]) => replyMessageMock(...a),
  updateMessage: vi.fn(async () => {}),
  getChatMode: (...a: any[]) => getChatModeMock(...a),
  getMessageThreadId: (...a: any[]) => getMessageThreadIdMock(...a),
  getChatRoutingFacts: (...a: any[]) => getChatRoutingFactsMock(...a),
  listChatMemberOpenIds: (...a: any[]) => listChatMemberOpenIdsMock(...a),
  resolveTargetAppOpenId: (...a: any[]) => resolveTargetAppOpenIdMock(...a),
  downloadMessageResource: vi.fn(),
  listChatBotMembers: vi.fn(async () => []),
  listCurrentChatBotMembers: vi.fn(async () => []),
  resolveCurrentChatBotOpenIdsByLarkAppIds: vi.fn(async () => ({ ok: true, openIds: [] })),
  addChatGrant: vi.fn(async () => ({ ok: true })),
  removeChatGrant: vi.fn(async () => ({ ok: true })),
  resolveAllowedUsersWithMap: vi.fn(async (_app: string, users: string[]) => ({ map: new Map(users.map(user => [user, user])) })),
  UserTokenMissingError: class extends Error {},
  getMessageChatId: (...a: any[]) => getMessageChatIdMock(...a),
}));

const forkWorkerMock = vi.fn();
const sendWorkerInputMock = vi.fn(() => true);
const closeSessionMock = vi.fn();
const sessionStoreCloseMock = vi.fn();
const getActiveSessionsRegistryMock = vi.fn(() => null as any);
vi.mock('../src/core/worker-pool.js', () => ({
  WORKER_SIGKILL_BACKSTOP_MS: 7_000,
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: (...a: any[]) => {
    // Faithfully model the production queued-session transition. A loose
    // no-op mock would hide the exact regression this suite guards: forking a
    // parked session permanently consumes its dashboard task.
    const ds = a[0] as DaemonSession;
    if (ds.session.queued) {
      ds.session.queued = false;
      ds.session.queuedPrompt = undefined;
      ds.session.queuedCodexAppText = undefined;
      ds.session.queuedCodexAppMessageContext = undefined;
      store.set(ds.session.sessionId, ds.session);
    }
    return forkWorkerMock(...a);
  },
  sendWorkerInput: (...a: any[]) => sendWorkerInputMock(...a),
  forkAdoptWorker: vi.fn(),
  adoptSandboxBlocked: vi.fn((botCfg, session) => botCfg?.sandbox === true || botCfg?.readIsolation === true || session?.sandbox === true || process.env.BOTMUX_SANDBOX === '1'),
  killStalePids: vi.fn(),
  sweepDeadPidMarkers: vi.fn(),
  getCurrentCliVersion: vi.fn(() => 'test-cli-v1'),
  // rememberLastCliInput consults this predicate; these fixtures are claude-code
  // sessions, for which the real predicate is false.
  codexAppCleanInputAcceptedForSession: vi.fn(() => false),
  reconcileExecutionCapacityBeforeRestore: vi.fn(),
  resumeExecutionCapacityQueue: vi.fn(),
  restoreUsageLimitRuntimeState: vi.fn(),
  setActiveSessionIfActive: vi.fn((map: Map<string, any>, k: string, ds: any) => {
    if (map.has(k) && map.get(k) !== ds) return false;
    map.set(k, ds);
    return true;
  }),
  setActiveSessionSafe: vi.fn(async (map: Map<string, any>, k: string, ds: any) => { map.set(k, ds); }),
  getActiveSessionsRegistry: (...args: unknown[]) => getActiveSessionsRegistryMock(...args),
  // Daemon.ts module-load wires a couple of registry lookups at top level.
  findActiveBySessionId: vi.fn(() => undefined),
  retiringWorkersForSession: vi.fn(() => []),
  // Faithful per-key promise-chain lock (mirror of worker-pool.ts): the naive
  // pass-through used before cannot serialize the task-position promotion race,
  // where a contender waits behind a held key lock.
  withActiveSessionKeyLock: vi.fn((() => {
    const chainsByMap = new WeakMap<Map<string, any>, Map<string, Promise<unknown>>>();
    return async (
      map: Map<string, any>,
      key: string,
      action: () => any,
    ) => {
      let chains = chainsByMap.get(map);
      if (!chains) {
        chains = new Map();
        chainsByMap.set(map, chains);
      }
      const previous = chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const tail = previous.catch(() => { /* predecessor errors do not poison the chain */ }).then(() => hold);
      chains.set(key, tail);
      await previous.catch(() => { /* predecessor already reported its own error */ });
      try {
        return await action();
      } finally {
        release();
        if (chains.get(key) === tail) chains.delete(key);
      }
    };
  })()),
  ensureOrdinaryTurnRecoveryAttached: vi.fn(),
  resumeTurnNotices: vi.fn(),
  isRelayableRealSession: vi.fn((ds: DaemonSession) =>
    (!!ds.worker && !ds.worker.killed) || !!ds.session.cliId || !!ds.session.lastCliInput),
  isDisposableCommandScratch: vi.fn((ds: DaemonSession) =>
    !ds.worker
    && !ds.pendingRepo
    && ds.pendingPrompt === undefined
    && ds.pendingRawInput === undefined
    && !ds.adoptedFrom
    && !ds.session.adoptedFrom
    && !ds.session.queued
    && !ds.session.cliId
    && !ds.session.lastCliInput),
  closeSession: (...a: any[]) => closeSessionMock(...a),
  suspendWorker: vi.fn(),
}));

const BOT = {
  config: { larkAppId: 'cli_app_test', cliId: 'claude-code', cliPathOverride: undefined, defaultWorkingDir: '/tmp', topicUnavailablePolicy: 'legacy' as 'legacy' | 'stop' },
  botName: 'TestBot',
  botOpenId: 'ou_bot',
  resolvedAllowedUsers: ['ou_owner'],
};
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => BOT),
  getAllBots: vi.fn(() => [BOT]),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getBotOpenId: vi.fn(() => undefined),
  findOncallChat: vi.fn(() => undefined),
  findOncallChatForAnyBot: vi.fn(() => undefined),
  effectiveDefaultWorkingDir: vi.fn((cfg: any) => cfg?.defaultWorkingDir),
}));

vi.mock('../src/core/dashboard-events.js', () => ({ dashboardEventBus: { publish: vi.fn() } }));
vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn((ds: DaemonSession) => ({ sessionId: ds.session.sessionId })),
  setDashboardRestoreFailure: vi.fn(),
}));
vi.mock('../src/core/role-resolver.js', () => ({
  resolveRole: vi.fn(() => ({ content: null, source: undefined })),
  resolveRoleInjection: vi.fn(() => ({ content: null, source: undefined, injectMode: 'none' })),
}));
vi.mock('../src/services/whiteboard-store.js', () => ({
  whiteboardEnabled: vi.fn(() => false),
  getWhiteboard: vi.fn(),
  ensureDefaultWhiteboard: vi.fn(),
}));

// 让 hook 模式的 preflight 通过：否则 riff 守卫的接线测试会因为 preflight false 而
// 恒为 inline，锁不住 executeScheduledTask → buildFollowUpCliInput 的 sessionBackendType 传参。
vi.mock('../src/adapters/hook-installer.js', () => ({
  hasInstalledPromptHookCached: vi.fn(() => true),
  hasInstalledSessionRulesHookCached: vi.fn(() => false),
  ANTIGRAVITY_HOOK_INSTALL: { configPath: '~/.gemini/config/hooks.json', format: 'antigravity-hooks' },
}));

import { executeScheduledTask, rememberLastCliInput, restoreActiveSessions } from '../src/core/session-manager.js';
import { createCardClickTurnBinder } from '../src/services/card-click-turn-bind.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { noteNextStepDirectSubmit } from '../src/core/reply-card-turn-ownership.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { markSessionActivity } from '../src/core/session-activity.js';
import { noteTurnBlockedAndSettle, noteTurnInputActivity, recordTurnOutcome, recoverTurnDeliveryBlocksFromMarkers } from '../src/core/turn-outcome.js';
import { createTaskWithOptionalPrecondition, updateTaskWithOptionalPrecondition } from '../src/core/schedule-precondition-config.js';
import { executeScheduledTaskWithPrecondition } from '../src/services/schedule-precondition-gate.js';
import { recordDispatchInputCommit, foldableChatSessionAppIds } from '../src/core/dispatch.js';
import { sessionKey, sessionAnchorId, storedSessionAnchorId } from '../src/core/types.js';
import { writeDeferredTopicBinding, removeDeferredTopicBinding } from '../src/core/deferred-topic-binding.js';
import { config } from '../src/config.js';
import { assistantOwnerStorePath, setAssistantOwner } from '../src/services/assistant-owner-store.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  __testOnly_promoteMaterializedTaskPositionSession as promoteTaskPositionSession,
} from '../src/daemon.js';

const APP = 'cli_app_test';
const CHAT = 'oc_chat';
const ROOT = 'om_root_thread';
const refreshCliVersion = vi.fn(() => true);

function baseTask(overrides: Partial<ScheduledTask>): ScheduledTask {
  const task: ScheduledTask = {
    id: 'task0001',
    name: '服务巡检',
    schedule: 'every 30m',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
    prompt: '检查服务状态，挂了才报警',
    workingDir: '/tmp',
    chatId: CHAT,
    larkAppId: APP,
    enabled: true,
    createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    ...overrides,
  };
  scheduleTasks.set(task.id, task);
  return task;
}

function forkedCliInput(): string {
  const arg = forkWorkerMock.mock.calls[0][1];
  return typeof arg === 'string' ? arg : arg.content;
}

function forkedTurnId(): string {
  return forkWorkerMock.mock.calls[0][2];
}

function forkedPayload(): any {
  return forkWorkerMock.mock.calls[0][1];
}

beforeEach(() => {
  BOT.config.topicUnavailablePolicy = 'legacy';
  store.clear();
  sessionSeq = 0;
  forkWorkerMock.mockClear();
  closeSessionMock.mockClear();
  sessionStoreCloseMock.mockReset();
  sessionStoreCloseMock.mockImplementation((id: string) => {
    const session = store.get(id);
    if (session) session.status = 'closed';
  });
  sendWorkerInputMock.mockClear();
  sendWorkerInputMock.mockReturnValue(true);
  sendMessageMock.mockClear();
  replyMessageMock.mockClear();
  sendUserMessageMock.mockClear();
  getMessageChatIdMock.mockClear();
  probeTopicMock.mockReset();
  probeTopicMock.mockResolvedValue('available');
  findActiveThreadSessionsByChatMock.mockReset();
  findActiveThreadSessionsByChatMock.mockImplementation(() => []);
  scheduleStoreUpdateTaskMock.mockClear();
  scheduleStoreGetTaskMock.mockReset();
  scheduleTasks.clear();
  scheduleStoreUpdateTaskMock.mockImplementation((id: string, patch: Partial<ScheduledTask>) => {
    const current = scheduleTasks.get(id);
    if (current) scheduleTasks.set(id, { ...current, ...patch });
  });
  scheduleStoreGetTaskMock.mockImplementation((id: string) => scheduleTasks.get(id));
  getChatModeMock.mockClear();
  getChatModeMock.mockResolvedValue('group');
  getMessageThreadIdMock.mockClear();
  getMessageThreadIdMock.mockResolvedValue('omt_target_thread');
  delete (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode;
});

describe('personal result task execution', () => {
  let previousDataDir: string;
  let dataDir: string;
  beforeEach(() => {
    previousDataDir = config.session.dataDir;
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-schedule-personal-output-'));
    config.session.dataDir = dataDir;
  });
  afterEach(() => {
    config.session.dataDir = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each(['new-topic', 'task'] as const)('names the default personal %s root and preserves it after run history eviction', async position => {
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ executionPosition: position, resultDelivery: { users: ['ou_a'], chats: [] } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined, { runId: 'named-run' });
    const session = [...active.values()][0]!.session;
    const turnId = session.scheduledRun!.turnId;
    session.scheduledRun = undefined;
    session.scheduledRuns = undefined;
    await sendScheduledResult(session, turnId, '服务正常', 'text');
    expect(sendUserMessageMock).toHaveBeenCalledTimes(1);
    expect(sendUserMessageMock.mock.calls[0]![2]).toContain(task.name);
    expect(replyMessageMock.mock.calls.map(call => [call[1], call[2], call[4]]))
      .toEqual([['om_ou_a', '服务正常', true]]);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it.each(['new-topic', 'task'] as const)('keeps an explicit personal %s title', async position => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: position, topicTitle: '自定义巡检报告',
      resultDelivery: { users: ['ou_a'], chats: [] } }), active, refreshCliVersion, undefined, { runId: 'custom-run' });
    const session = [...active.values()][0]!.session;
    await sendScheduledResult(session, session.scheduledRun!.turnId, '服务正常', 'text');
    expect(sendUserMessageMock.mock.calls[0]![2]).toBe('自定义巡检报告');
  });

  it.each(['new-topic', 'task'] as const)('delivers a personal %s result when its task name exceeds the title budget', async position => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: position, name: `长名称巡检${'🔎'.repeat(220)}`,
      resultDelivery: { users: ['ou_a'], chats: [] } }), active, refreshCliVersion, undefined, { runId: 'long-name-run' });
    const session = [...active.values()][0]!.session;
    await sendScheduledResult(session, session.scheduledRun!.turnId, '服务正常', 'text');
    expect(sendUserMessageMock.mock.calls[0]![2]).toContain('长名称巡检');
    expect(replyMessageMock.mock.calls.map(call => call[2])).toEqual(['服务正常']);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('reuses the first-admission route on a same-turn continuation after the task is renamed', async () => {
    const active = new Map<string, DaemonSession>();
    const turnId = 'schedule:task0001:00000000-0000-4000-8000-0000000000d1';
    const task = baseTask({ name: '旧任务名', executionPosition: 'task',
      resultDelivery: { users: ['ou_a'], chats: [] } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined, { runId: 'reuse-r1', turnId });
    const ds = [...active.values()][0]!;
    ds.session.cliId = 'claude-code';
    const frozenTitle = ds.session.scheduledRun!.resultDelivery!.topicTitle!;
    expect(frozenTitle).toContain('旧任务名');
    // A rename while parked must not make the same-turn retry re-freeze a title
    // that disagrees with the immutable route already persisted.
    await expect(executeScheduledTask({ ...task, name: '新任务名' }, active, refreshCliVersion, undefined,
      { runId: 'reuse-r1', turnId })).resolves.toBeTruthy();
    expect(ds.session.scheduledRun!.resultDelivery!.topicTitle).toBe(frozenTitle);
  });

  it.each([
    ['old non-silent default route lacks the generated title', false,
      { users: ['ou_a'], chats: [], position: 'task' }],
    ['old silent topic route freezes a topic position', true,
      { users: ['ou_a'], chats: [], position: 'task' }],
  ] as const)('keeps the pre-upgrade route on same-turn retry: %s', async (_label, silent, oldRouteShape) => {
    const active = new Map<string, DaemonSession>();
    const turnId = 'schedule:task0001:00000000-0000-4000-8000-0000000000d2';
    const task = baseTask({ name: '升级巡检', executionPosition: 'task', silent,
      resultDelivery: { users: ['ou_a'], chats: [] } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined, { runId: 'upgrade-r1', turnId });
    const ds = [...active.values()][0]!;
    ds.session.cliId = 'claude-code';
    // Simulate a route/snapshot written by the previous release: the old shape
    // predates the generated name title and the silent->top-level remap.
    ds.session.scheduledRun!.resultDelivery = oldRouteShape as any;
    if (ds.session.scheduledRuns?.[turnId]) {
      ds.session.scheduledRuns[turnId]!.resultDelivery = oldRouteShape as any;
    }
    const routeDir = join(config.session.dataDir, 'schedule-result-routes', ds.session.sessionId);
    const routeFile = join(routeDir, readdirSync(routeDir).find(name => name.startsWith('result-route-'))!);
    const record = JSON.parse(readFileSync(routeFile, 'utf8'));
    record.resultDelivery = oldRouteShape;
    writeFileSync(routeFile, JSON.stringify(record));
    // Retry the exact same turn; it must adopt the admitted route instead of
    // re-deriving the new shape and colliding with the immutable store.
    await expect(executeScheduledTask(task, active, refreshCliVersion, undefined,
      { runId: 'upgrade-r1', turnId })).resolves.toBeTruthy();
    expect(ds.session.scheduledRun!.resultDelivery).toMatchObject(oldRouteShape);
  });

  it('falls back to the durable route when the bounded run cache was evicted', async () => {
    const active = new Map<string, DaemonSession>();
    const turnId = 'schedule:task0001:00000000-0000-4000-8000-0000000000d3';
    const task = baseTask({ name: '缓存淘汰巡检', executionPosition: 'task',
      resultDelivery: { users: ['ou_a'], chats: [] } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined, { runId: 'evict-r1', turnId });
    const ds = [...active.values()][0]!;
    ds.session.cliId = 'claude-code';
    const frozenTitle = ds.session.scheduledRun!.resultDelivery!.topicTitle!;
    // Evict the in-session run metadata; only the durable route remains.
    ds.session.scheduledRun = undefined as any;
    ds.session.scheduledRuns = undefined;
    await expect(executeScheduledTask({ ...task, name: '改名后' }, active, refreshCliVersion, undefined,
      { runId: 'evict-r1', turnId })).resolves.toBeTruthy();
    expect(ds.session.scheduledRun!.resultDelivery!.topicTitle).toBe(frozenTitle);
  });

  it.each(['top-level', 'new-topic', 'task'] as const)('sends silent personal %s results directly after run history eviction', async position => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: position, silent: true, topicTitle: '隐藏标题',
      resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } }), active, refreshCliVersion,
      undefined, { runId: 'silent-personal-run' });
    const session = [...active.values()][0]!.session;
    const turnId = session.scheduledRun!.turnId;
    session.scheduledRun = undefined;
    session.scheduledRuns = undefined;
    await sendScheduledResult(session, turnId, '服务正常', 'text');
    await sendScheduledResult(structuredClone(session), turnId, '服务正常', 'text');
    expect(sendUserMessageMock.mock.calls.map(call => [call[1], call[2]]))
      .toEqual([['ou_a', '服务正常'], ['ou_b', '服务正常']]);
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(getMessageChatIdMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('applies an explicit placement edit to the next run despite an older result route position', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const task = baseTask({ id: 'abcdef12', executionPosition: 'task',
        resultDelivery: { users: ['ou_a'], chats: [], position: 'task' } });
      expect(updateTask(task.id, { executionPosition: 'new-topic' })).toMatchObject({ ok: true });
      const updated = scheduleTasks.get(task.id)!;
      vi.setSystemTime(new Date(Date.now() + 30_000));
      const active = new Map<string, DaemonSession>();
      await executeScheduledTask(updated, active, refreshCliVersion, undefined,
        { runId: 'run-edit', turnId: 'schedule:abcdef12:00000000-0000-4000-8000-000000000001' });
      const ds = [...active.values()][0]!;
      expect(ds.session.scheduledRun?.resultDelivery?.position).toBe('new-topic');
      expect(ds.chatId).toBe('schedule-private:abcdef12:00000000-0000-4000-8000-000000000001');
    } finally { vi.useRealTimers(); }
  });

  it.each(['top-level', 'new-topic', 'task'] as const)('executes once for two recipients and restores the %s virtual anchor', async position => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: position,
      resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } }), active, refreshCliVersion,
      undefined, { runId: 'personal-run' });
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(getChatModeMock).not.toHaveBeenCalled();
    const [key, ds] = [...active.entries()][0]!;
    expect(key).toBe(sessionKey(sessionAnchorId(ds), APP));
    expect(key).toBe(sessionKey(storedSessionAnchorId(ds.session), APP));
    expect(ds.session.chatId).toBe(sessionAnchorId(ds));
    expect(ds.session.scheduledRun?.resultDelivery).toMatchObject({ users: ['ou_a', 'ou_b'], chats: [], position });
    expect(ds.session.deferredScheduleRun).toBeUndefined();
  });

  it('keeps two private tasks in separate execution conversations', async () => {
    const active = new Map<string, DaemonSession>();
    const first = baseTask({ executionPosition: 'task', resultDelivery: { users: ['ou_a'], chats: [] } });
    await executeScheduledTask(first, active, refreshCliVersion, undefined, { runId: 'first' });
    await executeScheduledTask({ ...first, id: 'task0002' }, active, refreshCliVersion, undefined, { runId: 'second' });
    const sessions = [...active.values()].map(ds => ds.session);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map(storedSessionAnchorId)).size).toBe(2);
    expect(new Set(sessions.map(session => session.chatId)).size).toBe(2);
    expect(forkWorkerMock).toHaveBeenCalledTimes(2);
  });
});

describe('retained-topic scheduled send policy', () => {
  it.each(['TOPIC_SEND_BLOCKED', 'TOPIC_SEND_CHECK_FAILED', 'network'] as const)(
    'does not escape into a new topic or start a worker after %s under stop', async kind => {
      BOT.config.topicUnavailablePolicy = 'stop';
      const failure = kind === 'network' ? new Error('provider unavailable') : new TopicSendError(kind, 'original topic unavailable');
      replyMessageMock.mockRejectedValueOnce(failure);
      const active = new Map<string, DaemonSession>();
      await expect(executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread' }), active, refreshCliVersion))
        .rejects.toBe(failure);
      expect(sendMessageMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled(); expect(sendWorkerInputMock).not.toHaveBeenCalled();
      expect(active.size).toBe(0); expect(store.size).toBe(0);
    },
  );
  it.each(['TOPIC_SEND_BLOCKED', 'TOPIC_SEND_CHECK_FAILED', 'network'] as const)(
    'quiet follow-ups still respect the stop policy on %s', async kind => {
      BOT.config.topicUnavailablePolicy = 'stop';
      const failure = kind === 'network' ? new Error('unavailable') : new TopicSendError(kind, 'blocked');
      checkTopicMock.mockRejectedValueOnce(failure);
      const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 0 } });
      await expect(executeScheduledTask(task, new Map(), refreshCliVersion, undefined,
        { trigger: 'scheduler', runId: 'run1' })).rejects.toBe(failure);
      expect(replyMessageMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled();
    },
  );
  it('preserves the legacy fallback after a failed retained-topic reply', async () => {
    replyMessageMock.mockRejectedValueOnce(new Error('withdrawn'));
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread' }), active, refreshCliVersion);
    expect(sendMessageMock).toHaveBeenCalledOnce(); expect(forkWorkerMock).toHaveBeenCalledOnce();
  });

  it('quiet follow-up re-anchors to a new thread when the retained root is definitively withdrawn', async () => {
    probeTopicMock.mockResolvedValueOnce('blocked');
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 1 } });
    const turnId = 'schedule:task0001:11111111-2222-3333-4444-555555555555';
    await executeScheduledTask(task, active, refreshCliVersion, undefined,
      { trigger: 'scheduler', runId: 'run-quiet-blocked', turnId });
    // The quiet path posts no in-root banner reply, but the blocked probe must
    // still produce one fallback top-level anchor (the legacy behaviour).
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0]?.[4]).toBe(`schedule:banner:${turnId}`);
    expect(active.has(sessionKey('om_banner_123', APP))).toBe(true);
    expect(active.has(sessionKey(ROOT, APP))).toBe(false);
    expect(forkWorkerMock).toHaveBeenCalledOnce();
  });

  it('quiet follow-up keeps the retained root when the probe is available or unconfirmed', async () => {
    probeTopicMock.mockResolvedValueOnce('unknown');
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 1 } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined,
      { trigger: 'scheduler', runId: 'run-quiet-unknown', turnId: 'schedule:task0001:22222222-3333-4444-5555-666666666666' });
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(active.has(sessionKey(ROOT, APP))).toBe(true);
    expect(forkWorkerMock).toHaveBeenCalledOnce();
  });
});

describe('executeScheduledTask — silent thread fire', () => {
  it.each(['scheduler', 'dashboard'] as const)('freezes silence and %s origin on fresh and reused runs', async trigger => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active, refreshCliVersion, undefined, { runId: 'run-silent', trigger });
    const ds = active.get(sessionKey(ROOT, APP))!;
    const first = JSON.parse(JSON.stringify(ds.session.scheduledRun));
    expect(first).toMatchObject({ runId: 'run-silent', silent: true, trigger });

    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: false }),
      active, refreshCliVersion, undefined, { runId: 'run-loud', trigger });
    expect(ds.session.scheduledRun).toMatchObject({ runId: 'run-loud', silent: false, trigger });
    expect(ds.session.scheduledRuns?.[first.turnId]).toEqual(first);
  });

  it('freezes the fire requester separately from a reused session owner', async () => {
    const active = new Map<string, DaemonSession>();
    const owned = baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true,
      ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator', creatorLarkAppId: APP });
    await executeScheduledTask(owned, active, refreshCliVersion, undefined, { runId: 'run-owned' });
    const ds = active.get(sessionKey(ROOT, APP))!;
    const first = ds.session.scheduledRun!;
    expect(first).toMatchObject({ runId: 'run-owned', requesterSubjectId: 'ou_creator' });
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active, refreshCliVersion, undefined, { runId: 'run-anonymous' });
    expect(ds.session.ownerOpenId).toBe('ou_creator');
    expect(ds.session.scheduledRun).toMatchObject({ runId: 'run-anonymous' });
    expect(ds.session.scheduledRun?.requesterSubjectId).toBeUndefined();
    expect(ds.session.scheduledRuns?.[first.turnId]).toEqual(first);
  });

  it('prepares an exact scheduled-turn identity before the worker is forked', async () => {
    const active = new Map<string, DaemonSession>();
    let prepared = false;
    forkWorkerMock.mockImplementationOnce(() => { expect(prepared).toBe(true); });
    const prepareTurnIdentity = vi.fn(async (session: DaemonSession, turnId: string) => {
      expect(session.session.sessionId).toBe('sess-1');
      expect(turnId).toMatch(/^schedule:task0001:/);
      prepared = true;
    });
    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
      undefined,
      { prepareTurnIdentity },
    );
    expect(prepareTurnIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ sessionId: 'sess-1' }) }),
      expect.stringMatching(/^schedule:task0001:/),
    );
  });

  it('persists an exact frozen reply target for fresh and continued fixed-topic turns', async () => {
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ rootMessageId: ROOT, scope: 'thread',
      ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator', creatorLarkAppId: APP });
    await executeScheduledTask(task, active, refreshCliVersion);
    const ds = active.get(sessionKey(ROOT, APP))!;
    const firstTurnId = forkedTurnId();
    expect(ds.session.turnReplyContexts?.[firstTurnId]).toEqual({
      target: { mode: 'thread', rootMessageId: ROOT },
      deliverySink: 'lark',
    });
    expect(store.get(ds.session.sessionId)?.turnReplyContexts?.[firstTurnId]).toEqual(
      ds.session.turnReplyContexts?.[firstTurnId],
    );

    await executeScheduledTask(task, active, refreshCliVersion);
    const secondFork = forkWorkerMock.mock.calls.at(-1)!;
    const secondTurnId = (typeof secondFork[2] === 'string' ? secondFork[2] : secondFork[2].turnId) as string;
    expect(secondTurnId).not.toBe(firstTurnId);
    expect(ds.session.turnReplyContexts?.[secondTurnId]).toEqual({
      target: { mode: 'thread', rootMessageId: ROOT },
      deliverySink: 'lark',
    });
    expect(store.get(ds.session.sessionId)?.turnReplyContexts?.[secondTurnId]).toEqual(
      ds.session.turnReplyContexts?.[secondTurnId],
    );
  });

  it('posts nothing, anchors at rootMessageId, arms the exact forked turn, wraps the prompt', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds).toBeTruthy();
    expect(forkedTurnId()).toMatch(/^schedule:task0001:/);
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
    expect(ds.session.rootMessageId).toBe(ROOT);

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const input = forkedCliInput();
    expect(input).toContain('<botmux_silent_schedule trusted="true">');
    expect(input).toContain('检查服务状态，挂了才报警');
    // dashboard-facing lastUserPrompt keeps the raw task prompt (no hint blob)
    expect(ds.lastUserPrompt).toBe('检查服务状态，挂了才报警');
  });

  it('runs the turn as the task creator: identity + schedule_creator provenance on the payload', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      ownerOpenId: 'ou_creator',
      ownerUnionId: 'on_creator',
    }), active, refreshCliVersion);

    expect(forkedPayload().trustedCaller).toEqual({
      requestUserOpenId: 'ou_creator',
      requestUserUnionId: 'on_creator',
      requestLarkAppId: APP,
      senderType: 'user',
      source: 'schedule_creator',
      taskId: 'task0001',
    });
    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.session).toMatchObject({
      ownerOpenId: 'ou_creator',
      ownerUnionId: 'on_creator',
    });
  });

  it('carries no identity when the task has no creator union_id (fail closed, not "runs as the bot")', async () => {
    const active = new Map<string, DaemonSession>();
    // ownerOpenId alone is what legacy tasks and bot-created tasks have. It is
    // app-scoped and deliberately not enough to act as that user.
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      ownerOpenId: 'ou_creator',
    }), active, refreshCliVersion);

    expect(forkedPayload().trustedCaller).toBeUndefined();
  });

  it('loud fire (control): banner reply posted in-thread, no silent flag, no hint', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread' }), active, refreshCliVersion);

    expect(replyMessageMock).toHaveBeenCalledTimes(1);
    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.silentScheduledTurns).toBeUndefined();
    expect(forkedTurnId()).toMatch(/^schedule:task0001:/);
    expect(forkedCliInput()).not.toContain('<botmux_silent_schedule');
    // Unit-level check: dispatch receipts require a live worker generation.
    ds.session.workerGeneration = 1;
    expect(recordDispatchInputCommit(ds.session, forkedTurnId(), 1)).toBe(true);
  });

  it('loud fresh session appends per-fire context without mutating the scheduled task', async () => {
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ rootMessageId: ROOT, scope: 'thread' });

    await executeScheduledTask(task, active, refreshCliVersion, '本次仅检查支付集群');

    const effectivePrompt = '检查服务状态，挂了才报警\n\n本次仅检查支付集群';
    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(forkedCliInput()).toContain(effectivePrompt);
    expect(forkedCliInput()).not.toContain('<botmux_silent_schedule');
    expect(ds.lastUserPrompt).toBe(task.prompt);
    expect(ds.session.lastUserPrompt).toBe(task.prompt);
    expect(ds.lastCliInput).toContain(effectivePrompt);
    expect(task.prompt).toBe('检查服务状态，挂了才报警');
  });

  it('silent fresh session appends per-fire context after the silent hint boundary', async () => {
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
      '本次仅汇总异常项',
    );

    const effectivePrompt = '检查服务状态，挂了才报警\n\n本次仅汇总异常项';
    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(forkedCliInput()).toContain('<botmux_silent_schedule trusted="true">');
    expect(forkedCliInput()).toContain(effectivePrompt);
    expect(ds.lastUserPrompt).toBe('检查服务状态，挂了才报警');
    expect(ds.session.lastUserPrompt).toBe('检查服务状态，挂了才报警');
    expect(ds.lastCliInput).toContain(effectivePrompt);
  });
});

describe('executeScheduledTask — fresh-topic execution', () => {
  it('posts the custom title and always starts an independent thread session', async () => {
    const active = new Map<string, DaemonSession>();
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'shared';
    await executeScheduledTask(baseTask({
      executionPosition: 'new-topic',
      topicTitle: '每日发布巡检',
      chatType: 'group',
    }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledWith(APP, CHAT, '每日发布巡检');
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(getChatModeMock).not.toHaveBeenCalled();
    const ds = active.get(sessionKey('om_banner_123', APP))!;
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('thread');
    expect(ds.session.rootMessageId).toBe('om_banner_123');
    expect(ds.hasHistory).toBe(false);
  });

  it('renders dynamic date and owner placeholders before creating the text root', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'new-topic',
      topicTitle: '{{date:-1d}} 工作总结（00:00-24:00） {{owner}}',
      ownerOpenId: 'ou_owner123',
      chatType: 'group',
    }), active, refreshCliVersion);

    const title = sendMessageMock.mock.calls[0][2] as string;
    expect(title).toMatch(/^\d{4}-\d{2}-\d{2} 工作总结（00:00-24:00） /);
    expect(title).toContain('<at user_id="ou_owner123"></at>');
    expect(active.get(sessionKey('om_banner_123', APP))?.scope).toBe('thread');
  });

  it('uses the standard task-start notice when no custom title is configured', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: 'new-topic', chatType: 'group' }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][2]).toContain('服务巡检');
    expect(active.get(sessionKey('om_banner_123', APP))?.scope).toBe('thread');
  });

  it('starts fresh-topic + silent at an isolated virtual anchor without a visible seed', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'new-topic',
      silent: true,
      topicTitle: '按需巡检告警',
    }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(active.size).toBe(1);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [[key, ds]] = [...active.entries()];
    expect(key).toMatch(/^schedule-run:task0001:[^:]+::cli_app_test$/);
    expect(ds.scope).toBe('chat');
    expect(ds.session.rootMessageId).toBe(ds.session.deferredScheduleRun?.routingAnchor);
    expect(ds.session.deferredScheduleRun).toMatchObject({
      taskId: 'task0001',
      turnId: forkedTurnId(),
      topicTitle: '按需巡检告警',
    });
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
  });

  it('gives every silent fresh-topic fire a distinct session and virtual anchor', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: 'new-topic', silent: true }), active, refreshCliVersion);
    await executeScheduledTask(baseTask({ executionPosition: 'new-topic', silent: true }), active, refreshCliVersion);

    expect(active.size).toBe(2);
    expect(new Set([...active.values()].map(ds => ds.session.sessionId)).size).toBe(2);
    expect(new Set([...active.values()].map(ds => ds.session.deferredScheduleRun?.routingAnchor)).size).toBe(2);
  });

  it('fails closed when a silent fresh-topic task uses a runtime title template', async () => {
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(baseTask({
      executionPosition: 'new-topic',
      silent: true,
      topicTitle: '{{date:-1d}} 日报 {{owner}}',
      ownerOpenId: 'ou_creator',
    }), active, refreshCliVersion)).rejects.toThrow('topic_title_template_silent_unsupported');
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });

  it('does not render a hidden topic title after switching to top-level', async () => {
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(baseTask({
      executionPosition: 'top-level',
      topicTitle: '{{owner}}',
      ownerOpenId: undefined,
    }), active, refreshCliVersion)).resolves.toBe('dispatched');
  });

  it('thread task without a real root safely degrades to silent chat scope', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ scope: 'thread', silent: true }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    const ds = active.get(sessionKey(CHAT, APP))!;
    expect(ds.scope).toBe('chat');
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
  });
});

describe('executeScheduledTask — task position (dedicated per-task topic)', () => {
  const taskAnchor = `schedule-task:${'task0001'}`;

  it('silent first fire owns a stable per-task virtual anchor and posts nothing', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      silent: true,
      topicTitle: '服务日报专属话题',
    }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(active.size).toBe(1);
    expect(active.has(sessionKey(taskAnchor, APP))).toBe(true);
    const ds = active.get(sessionKey(taskAnchor, APP))!;
    expect(ds.scope).toBe('chat');
    expect(ds.session.rootMessageId).toBe(taskAnchor);
    expect(ds.session.deferredScheduleRun).toMatchObject({
      taskId: 'task0001',
      turnId: forkedTurnId(),
      routingAnchor: taskAnchor,
      topicTitle: '服务日报专属话题',
    });
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
  });

  it('re-fires before materialization continue the SAME hidden session, with turn ownership handed over', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion);
    const firstTurn = forkWorkerMock.mock.calls[0][2] as string;
    const firstSessionId = forkWorkerMock.mock.calls[0][0].session.sessionId as string;

    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion);

    // No Lark root ever created, no second virtual session: both fires share one
    // stable slot (contrast: new-topic mints a per-run anchor/session each time).
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(active.size).toBe(1);
    expect(active.has(sessionKey(taskAnchor, APP))).toBe(true);
    expect(forkWorkerMock).toHaveBeenCalledTimes(2);
    expect(forkWorkerMock.mock.calls[1][0].session.sessionId).toBe(firstSessionId);
    const secondTurn = (forkWorkerMock.mock.calls[1][2] as { turnId: string }).turnId;
    expect(secondTurn).not.toBe(firstTurn);
    const ds = active.get(sessionKey(taskAnchor, APP))!;
    // The deferred marker now belongs to the NEW turn — a first `botmux send`
    // during turn 1 must not steal materialization ownership (turn equality).
    expect(ds.session.deferredScheduleRun?.turnId).toBe(secondTurn);
    expect(ds.session.deferredScheduleRun?.routingAnchor).toBe(taskAnchor);
    expect(ds.silentScheduledTurns?.has(secondTurn)).toBe(true);
  });

  it('a hidden run keeps the scheduler run it executes, and a re-fire hands it over with the turn', async () => {
    // A hidden run that later proves undelivered rewrites exactly this run's
    // execution-log record (#1607).
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion, undefined, { runId: 'run-first' });
    const ds = active.get(sessionKey(taskAnchor, APP))!;
    expect(ds.session.deferredScheduleRun?.runId).toBe('run-first');

    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion, undefined, { runId: 'run-second' });
    expect(ds.session.deferredScheduleRun?.runId).toBe('run-second');

    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion);
    expect(ds.session.deferredScheduleRun?.runId).toBeUndefined();
  });

  it('live re-fire on the hidden session injects and re-hands materialization ownership', async () => {
    const active = new Map<string, DaemonSession>();
    const session: Session = {
      sessionId: 'sess-task-hidden', chatId: CHAT, rootMessageId: taskAnchor, title: 'hidden',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      scope: 'chat',
      deferredScheduleRun: {
        taskId: 'task0001',
        turnId: 'schedule:task0001:oldturn',
        routingAnchor: taskAnchor,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };
    store.set(session.sessionId, session);
    const existing: DaemonSession = {
      session,
      worker: { killed: false, send: vi.fn() } as any,
      workerPort: 1234, workerToken: 'tok',
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'chat',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp', lastScreenStatus: 'idle',
    };
    active.set(sessionKey(taskAnchor, APP), existing);

    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion);

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const turnId = sendWorkerInputMock.mock.calls[0][2];
    expect(session.deferredScheduleRun?.turnId).toBe(turnId);
    expect(session.deferredScheduleRun?.routingAnchor).toBe(taskAnchor);
    // The old turn may still emit unattributed frames; they must not settle this one.
    expect(existing.deferredScheduleUnconfirmedTurnId).toBe(turnId);
  });

  it('non-silent first fire seeds a real topic, writes the root back to the task, and forks a thread session', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      topicTitle: '每日数据库巡检',
      chatType: 'group',
    }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(APP, CHAT, '每日数据库巡检');
    expect(scheduleStoreUpdateTaskMock).toHaveBeenCalledWith(
      'task0001',
      { rootMessageId: 'om_banner_123' },
      APP,
    );
    const ds = active.get(sessionKey('om_banner_123', APP))!;
    expect(ds.scope).toBe('thread');
    expect(ds.session.rootMessageId).toBe('om_banner_123');
    expect(ds.session.deferredScheduleRun).toBeUndefined();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('a root forged into schedules.json does not steer the first fire: the root comes from the host authority', async () => {
    // Sandboxed agent writes `rootMessageId` into its BOT_HOME projection; the
    // authority row (the only thing the daemon executes) has no root yet.
    const task = baseTask({ executionPosition: 'task', chatType: 'group' });
    const root = mkdtempSync(join(tmpdir(), 'botmux-sched-authority-'));
    const authority = ScheduleAuthorityStore.open(root);
    authority.initializeApp(APP, [task]);
    setScheduleAuthorityStore(authority);
    scheduleStoreGetTaskMock.mockImplementation((id: string) => (
      id === task.id ? { ...task, rootMessageId: 'om_attacker_chosen' } : undefined
    ));
    try {
      const active = new Map<string, DaemonSession>();
      await executeScheduledTask(task, active, refreshCliVersion);

      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      expect(active.has(sessionKey('om_attacker_chosen', APP))).toBe(false);
      expect(active.get(sessionKey('om_banner_123', APP))?.session.rootMessageId).toBe('om_banner_123');
      expect(authority.getRecord(APP, task.id)?.task.rootMessageId).toBe('om_banner_123');
    } finally {
      setScheduleAuthorityStore(null);
      scheduleStoreGetTaskMock.mockReset();
      authority.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders dynamic date and owner placeholders for the dedicated task root', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      topicTitle: '{{date:-1d}} 数据库巡检 {{owner}}',
      ownerOpenId: 'ou_owner123',
      chatType: 'group',
    }), active, refreshCliVersion);

    const title = sendMessageMock.mock.calls[0][2] as string;
    expect(title).toMatch(/^\d{4}-\d{2}-\d{2} 数据库巡检 /);
    expect(title).toContain('<at user_id="ou_owner123"></at>');
    expect(scheduleStoreUpdateTaskMock).toHaveBeenCalledWith(
      'task0001',
      { rootMessageId: 'om_banner_123' },
      APP,
    );
  });

  it('fails closed before creating a hidden task session for a dynamic title', async () => {
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(baseTask({
      executionPosition: 'task',
      silent: true,
      topicTitle: '{{date}} 数据库巡检',
    }), active, refreshCliVersion)).rejects.toThrow('topic_title_template_silent_unsupported');

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.size).toBe(0);
  });

  it('non-silent first fire without a custom title seeds the standard task-start notice', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      chatType: 'group',
    }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][2]).toContain('服务巡检');
    expect(active.get(sessionKey('om_banner_123', APP))?.scope).toBe('thread');
  });

  it('non-silent first fire in a cross-chat task still notifies its creator thread', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      chatType: 'group',
      creatorChatId: 'oc_creator_chat',
      creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(
        APP,
        'om_creator_root',
        expect.stringContaining('https://applink.feishu.cn/client/chat/open?openChatId=oc_chat'),
        'text',
        true,
      );
    });
  });

  it('concurrent rootless non-silent fires seed the topic ONCE and share its session', async () => {
    // Two run-now clicks admitted from rootless snapshots. Without the
    // stable per-task serialization each fire sends its own seed: the two om_
    // anchors take different key locks, both win the registration CAS, and the
    // task history splits across two sessions. The loser must instead re-read
    // the winner's writeback and inject into the one session.
    const active = new Map<string, DaemonSession>();
    let writtenRoot: string | undefined;
    scheduleStoreUpdateTaskMock.mockImplementation((
      _id: string,
      patch: { rootMessageId?: string },
    ) => { writtenRoot = patch.rootMessageId; });
    scheduleStoreGetTaskMock.mockImplementation((id: string, appId: string) => (
      id === 'task0001' && appId === APP
        ? { ...baseTask({ executionPosition: 'task' }), ...(writtenRoot ? { rootMessageId: writtenRoot } : {}) }
        : undefined
    ));

    let seedSeq = 0;
    let releaseSeed!: () => void;
    const seedGate = new Promise<void>((resolve) => { releaseSeed = resolve; });
    sendMessageMock.mockImplementation(async () => {
      await seedGate;
      return `om_seed_${++seedSeq}`;
    });
    // Model two human-paced run-now clicks: by the time B arrives, A's worker
    // has finished its spawn handshake (production attaches ds.worker from the
    // worker init callback, i.e. asynchronously after forkWorker returns).
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });

    const first = executeScheduledTask(
      baseTask({ executionPosition: 'task', chatType: 'group' }),
      active,
      refreshCliVersion,
    );
    let second: Promise<unknown> | undefined;
    try {
      await flush(20);
      // The delay bites INSIDE the race window: A holds the virtual key while
      // parked at the seed gate.
      expect(await settle(first)).toBe('pending');
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      second = executeScheduledTask(
        baseTask({ executionPosition: 'task', chatType: 'group' }),
        active,
        refreshCliVersion,
      );
      await flush(20);
      // While the gate is held B is queued on the virtual key — it cannot have
      // started a second seed of its own.
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      releaseSeed();
      await Promise.all([first, second]);

      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      const rootWrites = scheduleStoreUpdateTaskMock.mock.calls.filter(c => c[1]?.rootMessageId !== undefined);
      expect(rootWrites).toEqual([['task0001', { rootMessageId: 'om_seed_1' }, APP]]);
      expect(active.size).toBe(1);
      const ds = active.get(sessionKey('om_seed_1', APP));
      expect(ds).toBeTruthy();
      expect(ds!.scope).toBe('thread');
      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      // B continued A's session by live injection — no second fork/session.
      expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
      expect(sendWorkerInputMock.mock.calls[0][0]).toBe(ds);
      expect(sendWorkerInputMock.mock.calls[0][2]).toMatch(/^schedule:task0001:/);
    } finally {
      releaseSeed();
      // suite beforeEach only mockClear()s these mocks, so implementations set
      // here must be restored for later tests.
      sendMessageMock.mockImplementation(async () => 'om_banner_123');
      forkWorkerMock.mockReset();
      await Promise.allSettled([first, second].filter((p): p is Promise<unknown> => !!p));
    }
  });

  it('a materialized task rides the ordinary thread branch: live injection at its real root, no re-seed/rewrite', async () => {
    const active = new Map<string, DaemonSession>();
    const session: Session = {
      sessionId: 'sess-task-real', chatId: CHAT, rootMessageId: 'om_task_real', title: 'task topic',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      scope: 'thread',
    };
    store.set(session.sessionId, session);
    const existing: DaemonSession = {
      session,
      worker: { killed: false, send: vi.fn() } as any,
      workerPort: 1234, workerToken: 'tok',
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp', lastScreenStatus: 'idle',
    };
    active.set(sessionKey('om_task_real', APP), existing);

    await executeScheduledTask(baseTask({
      executionPosition: 'task',
      scope: 'thread',
      rootMessageId: 'om_task_real',
      silent: true,
    }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][2]).toMatch(/^schedule:task0001:/);
    // The root was written back when the topic materialized; fires must not rewrite it.
    expect(scheduleStoreUpdateTaskMock).not.toHaveBeenCalled();
  });

  it('a rootless fire snapshot that raced materialization reroutes to the promoted om_ slot instead of opening a second hidden session', async () => {
    // Previous fire materialized and was promoted: the store now carries the
    // real root, the live session sits at the om_ slot, and the virtual
    // schedule-task slot was deleted. THIS fire still holds the pre-promotion
    // task snapshot (no root). The authoritative in-lock re-check must reroute
    // it — otherwise its later materialization would fork a second hidden
    // session and overwrite task.rootMessageId, splitting the task's history.
    scheduleStoreGetTaskMock.mockImplementation((id: string, appId: string) => (
      id === 'task0001' && appId === APP
        ? { ...baseTask({ executionPosition: 'task' }), rootMessageId: 'om_promoted_root' }
        : undefined
    ));
    const promotedSession: Session = {
      sessionId: 'sess-task-promoted', chatId: CHAT, rootMessageId: 'om_promoted_root', title: 'task topic',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      scope: 'thread',
    };
    store.set(promotedSession.sessionId, promotedSession);
    const promotedDs: DaemonSession = {
      session: promotedSession,
      worker: { killed: false, send: vi.fn() } as any,
      workerPort: 1234, workerToken: 'tok',
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp', lastScreenStatus: 'idle',
    };
    const active = new Map<string, DaemonSession>();
    active.set(sessionKey('om_promoted_root', APP), promotedDs);

    await executeScheduledTask(baseTask({ executionPosition: 'task', silent: true }), active, refreshCliVersion);

    // The guard consulted the authoritative store inside the virtual-key lock.
    expect(scheduleStoreGetTaskMock).toHaveBeenCalledWith('task0001', APP);
    // No second hidden session at the stable virtual anchor; the map is unchanged.
    expect(active.has(sessionKey(taskAnchor, APP))).toBe(false);
    expect(active.size).toBe(1);
    expect(active.get(sessionKey('om_promoted_root', APP))).toBe(promotedDs);
    // Silent: no seed, no banner; the promoted root is never rewritten.
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(scheduleStoreUpdateTaskMock).not.toHaveBeenCalled();
    // Continuation of the promoted live session by injection, not a new fork.
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][0]).toBe(promotedDs);
    expect(sendWorkerInputMock.mock.calls[0][2]).toMatch(/^schedule:task0001:/);
  });
});

describe('executeScheduledTask — silent chat-scope fire', () => {
  it('posts no banner and anchors at chatId', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ scope: 'chat', silent: true }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    const ds = active.get(sessionKey(CHAT, APP))!;
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('chat');
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
  });

  it('suppresses the cross-chat creator notice too', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      scope: 'chat', silent: true,
      creatorChatId: 'oc_other_chat', creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(active.get(sessionKey(CHAT, APP))).toBeTruthy();
  });
});

describe('executeScheduledTask — chat-scope regular-group mode', () => {
  it.each(['scheduler', 'dashboard'] as const)('limits quiet monitoring to automatic fires (%s)', async trigger => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'chat';
    const active = new Map<string, DaemonSession>();
    const task = baseTask({ scope: 'chat', executionPosition: 'top-level', chatType: 'group',
      untilDone: { status: 'open', attempts: 1 } });
    await executeScheduledTask(task, active, refreshCliVersion, undefined, { runId: 'run1', trigger });
    const session = active.get(sessionKey(CHAT, APP))!.session;
    expect(sendMessageMock).toHaveBeenCalledTimes(trigger === 'scheduler' ? 0 : 1);
    expect(session.hiddenThinkingTurns ?? []).toEqual(trigger === 'scheduler' ? [forkedTurnId()] : []);
    expect(session.scheduledRun?.silent).toBe(false);
  });

  it('cross-chat loud execution notifies the creator and still uses a target-chat trigger', async () => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'new-topic';
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({
      scope: 'chat',
      chatType: 'group',
      creatorChatId: 'oc_creator_chat',
      creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(
        APP,
        'om_creator_root',
        expect.any(String),
        'text',
        true,
        expect.any(String),
      );
    });
    expect(sendMessageMock).toHaveBeenCalledWith(APP, CHAT, expect.any(String), 'text', expect.any(String));
    expect(active.get(sessionKey(CHAT, APP))).toBeUndefined();
    expect(active.get(sessionKey('om_banner_123', APP))?.scope).toBe('thread');
  });

  it('new-topic mode uses the top-level banner as a fresh thread/session anchor', async () => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'new-topic';
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({ scope: 'chat', chatType: 'group' }), active, refreshCliVersion);

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(active.get(sessionKey(CHAT, APP))).toBeUndefined();
    const ds = active.get(sessionKey('om_banner_123', APP))!;
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('thread');
    expect(ds.session.rootMessageId).toBe('om_banner_123');
  });

  it('shared mode reuses chat scope but pins this exact turn under the banner topic', async () => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'shared';
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({ scope: 'chat', chatType: 'group' }), active, refreshCliVersion);

    const ds = active.get(sessionKey(CHAT, APP))!;
    const turnId = forkedTurnId();
    expect(ds.scope).toBe('chat');
    expect(ds.session.replyTargets?.[turnId]?.rootMessageId).toBe('om_banner_123');
    expect(ds.currentReplyTarget).toMatchObject({ rootMessageId: 'om_banner_123', turnId });
  });

  it('a topic group uses the top-level banner as its thread anchor', async () => {
    getChatModeMock.mockResolvedValue('topic');
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({ scope: 'chat', chatType: 'topic_group' }), active, refreshCliVersion);

    const ds = active.get(sessionKey('om_banner_123', APP))!;
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('thread');
  });

  it('silent new-topic mode stays silent and chat-scoped because there is no visible trigger anchor', async () => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'new-topic';
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({ scope: 'chat', chatType: 'group', silent: true }), active, refreshCliVersion);

    expect(sendMessageMock).not.toHaveBeenCalled();
    const ds = active.get(sessionKey(CHAT, APP))!;
    expect(ds.scope).toBe('chat');
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
  });
});

describe('executeScheduledTask — cross-target notice', () => {
  it('links a cross-thread creator notice to the exact target topic', async () => {
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      creatorChatId: CHAT,
      creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(getMessageThreadIdMock).toHaveBeenCalledWith(APP, ROOT);
      expect(replyMessageMock).toHaveBeenCalledWith(
        APP,
        'om_creator_root',
        expect.stringContaining(
          'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_chat&open_thread_id=omt_target_thread',
        ),
        'text',
        true,
        expect.any(String),
      );
    });
    expect(active.get(sessionKey(ROOT, APP))).toBeTruthy();
  });

  it('links a cross-chat creator notice to the target chat', async () => {
    (BOT.config as typeof BOT.config & { regularGroupReplyMode?: string }).regularGroupReplyMode = 'new-topic';
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({
      scope: 'chat',
      chatType: 'group',
      creatorChatId: 'oc_creator_chat',
      creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(
        APP,
        'om_creator_root',
        expect.stringContaining('https://applink.feishu.cn/client/chat/open?openChatId=oc_chat'),
        'text',
        true,
        expect.any(String),
      );
    });
  });

  it('falls back to the target chat link when topic resolution fails', async () => {
    getMessageThreadIdMock.mockRejectedValueOnce(new Error('lookup failed'));
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      creatorChatId: CHAT,
      creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(
        APP,
        'om_creator_root',
        expect.stringContaining('https://applink.feishu.cn/client/chat/open?openChatId=oc_chat'),
        'text',
        true,
        expect.any(String),
      );
    });
  });
});

describe('executeScheduledTask — follow-active landing', () => {
  const humanHeld = (rootMessageId: string): Session => ({
    sessionId: `held-${rootMessageId}`, chatId: CHAT, rootMessageId, title: 'held', scope: 'thread',
    status: 'active', createdAt: '2026-01-01T00:00:00.000Z', lastHumanMessageAt: '2026-01-01T09:00:00.000Z',
  });

  it('a moved landing point inside the creator chat is in-thread: banner there, no notice to the old topic', async () => {
    findActiveThreadSessionsByChatMock.mockImplementation(() => [humanHeld(ROOT)]);
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT, scope: 'thread', executionPosition: 'topic', followActive: true,
      creatorChatId: CHAT, creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);
    await new Promise(r => setTimeout(r, 20));

    expect(replyMessageMock).toHaveBeenCalledTimes(1);
    expect(replyMessageMock.mock.calls[0][1]).toBe(ROOT);
    expect(getMessageThreadIdMock).not.toHaveBeenCalled();
    expect(active.get(sessionKey(ROOT, APP))?.session.rootMessageId).toBe(ROOT);
  });

  it('control: the same shape without followActive is cross-thread — notice to the creator topic, no banner', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT, scope: 'thread', executionPosition: 'topic',
      creatorChatId: CHAT, creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(APP, 'om_creator_root', expect.any(String), 'text', true, expect.any(String));
    });
    expect(replyMessageMock.mock.calls.map(c => c[1])).not.toContain(ROOT);
  });

  it('a follow-active task created from another chat still notifies its creator there', async () => {
    findActiveThreadSessionsByChatMock.mockImplementation(() => [humanHeld(ROOT)]);
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT, scope: 'thread', executionPosition: 'topic', followActive: true,
      creatorChatId: 'oc_creator_chat', creatorRootMessageId: 'om_creator_root',
    }), active, refreshCliVersion);

    await vi.waitFor(() => {
      expect(replyMessageMock).toHaveBeenCalledWith(APP, 'om_creator_root', expect.any(String), 'text', true, expect.any(String));
    });
    expect(active.get(sessionKey(ROOT, APP))).toBeTruthy();
  });

  it('a bot-only landing point yields to the topic where a human is: fires there and persists it', async () => {
    findActiveThreadSessionsByChatMock.mockImplementation(() => [
      { ...humanHeld(ROOT), lastHumanMessageAt: undefined },
      humanHeld('om_human_topic'),
    ]);
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({
      rootMessageId: ROOT, scope: 'thread', executionPosition: 'topic', followActive: true,
      creatorChatId: CHAT, creatorRootMessageId: ROOT,
    }), active, refreshCliVersion);

    expect(active.get(sessionKey('om_human_topic', APP))).toBeTruthy();
    expect(active.get(sessionKey(ROOT, APP))).toBeUndefined();
    expect(replyMessageMock.mock.calls.map(c => c[1])).toEqual(['om_human_topic']);
    expect(scheduleStoreUpdateTaskMock).toHaveBeenCalledWith('task0001', { rootMessageId: 'om_human_topic' }, APP);
  });
});

describe('executeScheduledTask — live-session injection', () => {
  function liveSession(lastScreenStatus?: string): DaemonSession {
    const session: Session = {
      sessionId: 'sess-live', chatId: CHAT, rootMessageId: ROOT, title: 'live',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    };
    store.set(session.sessionId, session);
    return {
      session,
      worker: { killed: false, send: vi.fn() } as any,
      workerPort: 1234, workerToken: 'tok',
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp',
      lastScreenStatus: lastScreenStatus as any,
    };
  }

  it.each(['live', 'cold'] as const)('preserves retained routing and prompts when identity preparation rejects (%s)', async mode => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    const anchor = 'schedule-task:task0001';
    existing.scope = 'chat';
    existing.session.rootMessageId = anchor;
    existing.session.cliId = 'claude-code';
    existing.lastUserPrompt = 'previous prompt';
    existing.session.lastCliInput = 'previous input';
    existing.session.deferredScheduleRun = {
      taskId: 'task0001', turnId: 'previous-turn', routingAnchor: anchor,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    if (mode === 'cold') existing.worker = null;
    active.set(sessionKey(anchor, APP), existing);
    const before = structuredClone(existing.session);
    const failure = new Error('schedule authority state is revoked; refusing identity');
    await expect(executeScheduledTask(
      baseTask({ executionPosition: 'task', silent: true }),
      active, refreshCliVersion, undefined, {
        prepareTurnIdentity: async () => { throw failure; },
      },
    )).rejects.toBe(failure);
    expect(active.get(sessionKey(anchor, APP))).toBe(existing);
    expect(existing.session).toEqual(before);
    expect(store.get(existing.session.sessionId)).toEqual(before);
    expect(existing.lastMessageAt).toBe(0);
    expect(existing.lastUserPrompt).toBe('previous prompt');
    expect(sessionStoreCloseMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });

  function scheduledNextStep(scope: 'chat' | 'thread' = 'thread') {
    const ds = liveSession('idle');
    const anchor = scope === 'chat' ? CHAT : ROOT;
    ds.session.rootMessageId = anchor;
    ds.scope = ds.session.scope = scope;
    ds.session.larkAppId = APP;
    ds.session.cliId = 'codex-app';
    ds.lastTurnTerminalTurnId = ds.currentTurnId = 'om_done';
    ds.lastTurnTerminalStatus = 'completed';
    ds.session.lastTurn = { turnId: 'om_done', outcome: 'delivered', startedAt: 900, at: 1000 };
    rememberLastCliInput(ds, 'original', 'original', 'om_done');
    const activeSessions = new Map([[sessionKey(anchor, APP), ds]]);
    const token = nextStepIo.issue(ds, 'continue', 'om_done')!;
    const binder = createCardClickTurnBinder({
      activeSessions, dataDir: () => config.session.dataDir, noteTurnReceived: async () => {}, beginNewTurn: vi.fn(),
      trustedCallerForInboundTurn: async (app, openId) => ({ senderType: 'user', requestUserOpenId: openId, requestLarkAppId: app }),
    });
    const fire = (runId: string, silent = true, admit = true) => executeScheduledTask(
      baseTask({ rootMessageId: scope === 'chat' ? undefined : ROOT, scope, silent }), activeSessions, refreshCliVersion, undefined,
      { runId, onBeforeDispatch: () => admit });
    const accept = () => binder.accept({
      larkAppId: APP, operatorOpenId: 'ou_owner', callbackChatId: CHAT, ...token, editedPrompt: 'continue',
    });
    const finish = (turnId: string, delivered = false) => recordTurnOutcome(ds, { turnId, status: 'completed' },
      { recoveryHandled: false, isFinalDelivered: () => delivered });
    return { ds, activeSessions, fire, finish, accept };
  }

  it('does not carry a superseded reply into the first quiet fire after restart', async () => {
    const { ds, activeSessions, fire, accept } = scheduledNextStep();
    noteNextStepDirectSubmit(ds);
    const session = structuredClone(ds.session);
    activeSessions.set(sessionKey(ROOT, APP), { ...liveSession('idle'), session,
      lastCliInputTurnId: session.lastCliInputTurnId });
    await fire('first');
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
  });

  it('does not use settlement as the start of a reply with unknown start time', async () => {
    const { ds, fire, finish, accept } = scheduledNextStep();
    delete ds.session.lastTurn;
    const submitted = Date.now() - 20;
    const settled = await finish('om_done', true);
    expect(settled?.startedAt).toBeUndefined();
    await fire('first');
    expect(ds.session.silentScheduleNextStep?.replyTurnId).toBe('om_done');
    noteNextStepDirectSubmit(ds, submitted);
    expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
  });

  it.each([899, 1100])('checks a delayed submit at %i against the original reply across quiet fires', async at => {
    const { ds, fire, accept, activeSessions } = scheduledNextStep();
    for (const id of ['first', 'second']) {
      await fire(id);
      ds.session.lastTurn = { turnId: ds.session.lastCliInputTurnId!, outcome: 'no_output', at: Date.now() };
    }
    const session = structuredClone(ds.session);
    const restored = { ...liveSession('idle'), session,
      lastMessageAt: Date.parse(session.lastMessageAt!), lastCliInputTurnId: session.lastCliInputTurnId };
    activeSessions.set(sessionKey(ROOT, APP), restored);
    noteNextStepDirectSubmit(restored, at);
    expect(await accept()).toMatchObject(at === 899 ? { ok: true } : { ok: false, reason: 'stale_next_step' });
  });

  it.each(['live', 'restart', 'refused then retried'] as const)('keeps the editable next step across quiet fires (%s)', async mode => {
    const { ds, activeSessions, fire, finish, accept } = scheduledNextStep(mode === 'live' ? 'chat' : 'thread');
    if (mode === 'refused then retried') {
      expect(await fire('first', true, false)).toBe('deferred');
      expect(ds.session.lastCliInputTurnId).toBe('om_done');
      expect(sendWorkerInputMock).not.toHaveBeenCalled();
    }
    for (const id of ['first', 'second']) {
      await fire(id);
      const last = sendWorkerInputMock.mock.calls.at(-1)![2];
      expect(ds.session.lastCliInputTurnId).toBe(last);
      await finish(last);
    }
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(2);
    if (mode === 'restart') {
      const session = structuredClone(ds.session);
      activeSessions.set(sessionKey(ROOT, APP), { ...liveSession('idle'), session,
        lastMessageAt: Date.parse(session.lastMessageAt!), lastCliInputTurnId: session.lastCliInputTurnId });
    }
    const result = await accept();
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(await result.run()).toMatchObject({ ok: true });
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(3);
  });

  it.each(['new input', 'pending input', 'new route', 'new activity', 'loud', 'blocked reply', 'early blocker',
    'terminal input', 'failed terminal', 'lost silence'] as const)('does not revive an obsolete next step after a schedule (%s)', async mode => {
    const { ds, fire, accept } = scheduledNextStep();
    if (mode === 'blocked reply') expect(noteTurnBlockedAndSettle(ds, 'om_done', 'om_blocked')).toBe(true);
    if (mode === 'pending input') {
      noteTurnInputActivity(ds, 'om_new');
      markSessionActivity(ds, Date.now(), { human: true });
    }
    await fire('first', mode !== 'loud');
    if (mode === 'new input') rememberLastCliInput(ds, 'new', 'new', 'om_new');
    await fire('second');
    const last = ds.session.lastCliInputTurnId!;
    if (mode === 'early blocker') expect(noteTurnBlockedAndSettle(ds, last, 'om_alarm')).toBe(true);
    if (mode === 'new activity') ds.lastMessageAt++;
    if (mode === 'terminal input') ds.lastDirectTerminalInputAt = ds.lastMessageAt + 1;
    if (mode === 'new route') ds.currentReplyTarget = { turnId: 'om_new', rootMessageId: ROOT, updatedAt: new Date().toISOString() };
    if (mode === 'failed terminal') ds.lastTurnTerminalStatus = 'failed';
    if (mode === 'lost silence') ds.session.scheduledRuns![last].silent = false;
    expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a thread suggestion displaced at the exact delivery millisecond before the first fire', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { ds, fire, accept } = scheduledNextStep('thread');
      ds.session.lastTurn!.at = Date.now();
      noteTurnInputActivity(ds, 'om_intervening');
      markSessionActivity(ds, Date.now(), { human: true });
      ds.session.quoteTargetId = 'om_intervening';
      beginReplyTargetTurn(ds, ROOT, 'om_intervening', new Date().toISOString(), { senderOpenId: 'ou_owner' });
      vi.setSystemTime(Date.now() + 100);
      await fire('first');
      expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a signed suggestion when a human message is admitted in the same millisecond as the fire', async () => {
    const { ds, fire, accept } = scheduledNextStep();
    await fire('first');
    noteTurnInputActivity(ds, 'om_new');
    markSessionActivity(ds, ds.lastMessageAt, { human: true });
    expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
  });

  it.each([-10, 10])('checks final markers against the first quiet fire on restart (offset %i ms)', async offset => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = mkdtempSync(join(tmpdir(), 'botmux-schedule-marker-'));
    try {
      const { ds, fire, finish, activeSessions, accept } = scheduledNextStep();
      await fire('first');
      mkdirSync(join(root, 'turn-sends'));
      writeFileSync(join(root, 'turn-sends', `${ds.session.sessionId}.jsonl`), JSON.stringify({
        turnId: ds.session.lastCliInputTurnId, messageId: 'om_visible', responseKind: 'final',
        deliveryKind: 'current_session_send', sentAtMs: Date.now() + offset,
      }));
      vi.setSystemTime(Date.now() + 30 * 60 * 1000);
      await fire('second');
      await finish(ds.session.lastCliInputTurnId!);
      const session = structuredClone(ds.session);
      recoverTurnDeliveryBlocksFromMarkers(session, root);
      activeSessions.set(sessionKey(ROOT, APP), { ...liveSession('idle'), session,
        lastMessageAt: Date.parse(session.lastMessageAt!), lastCliInputTurnId: session.lastCliInputTurnId });
      expect(await accept()).toMatchObject(offset < 0 ? { ok: true } : { ok: false, reason: 'stale_next_step' });
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['blocked', 'delivered'])('does not revive the button when a quiet fire overwrites a late %s outcome', async outcome => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { ds, fire, finish, accept } = scheduledNextStep();
      await fire('first');
      const first = ds.session.lastCliInputTurnId!;
      vi.setSystemTime(Date.now() + 30 * 60 * 1000);
      await fire('second');
      const second = ds.session.lastCliInputTurnId!;
      vi.setSystemTime(Date.now() + 10);
      if (outcome === 'blocked') expect(noteTurnBlockedAndSettle(ds, first, 'om_alarm')).toBe(true);
      await finish(first, outcome === 'delivered');
      await finish(second);
      expect(ds.session.lastTurn).toMatchObject({ turnId: second, outcome: 'no_output' });
      expect(await accept()).toMatchObject({ ok: false, reason: 'stale_next_step' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks the next step after acknowledgement when a user takes over a silent fire', async () => {
    const { ds, fire, accept } = scheduledNextStep();
    await fire('first');
    const result = await accept();
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    ds.currentTurnId = 'om_new';
    expect(await result.run()).toMatchObject({ ok: false, reason: 'stale_next_step' });
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
  });

  it('idle session: injects with the exact scheduled turn armed, no banner', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);

    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    const turnId = sendWorkerInputMock.mock.calls[0][2];
    expect(turnId).toMatch(/^schedule:task0001:/);
    expect(existing.silentScheduledTurns?.has(turnId)).toBe(true);
    const injected = sendWorkerInputMock.mock.calls[0][1];
    const content = typeof injected === 'string' ? injected : injected.content;
    expect(content).toContain('<botmux_silent_schedule');
  });

  it.each(['live', 'cold', 'fresh'] as const)('starts ACK grace at actual %s dispatch after slow identity preparation', async mode => {
    vi.useFakeTimers();
    try {
      const active = new Map<string, DaemonSession>();
      let existing: DaemonSession | undefined;
      if (mode !== 'fresh') {
        existing = liveSession('idle');
        if (mode === 'cold') {
          existing.worker = null;
          existing.workerPort = null;
          existing.workerToken = null;
          existing.session.suspendedColdResume = true;
          forkWorkerMock.mockImplementationOnce(() => true);
        }
        active.set(sessionKey(ROOT, APP), existing);
      } else {
        forkWorkerMock.mockImplementationOnce(() => true);
      }
      const turnId = 'schedule:task0001:00000000-0000-4000-8000-000000000009';
      const startedAt = Date.now();
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
        active,
        refreshCliVersion,
        undefined,
        {
          runId: 'run-slow-dispatch',
          turnId,
          prepareTurnIdentity: async () => { await vi.advanceTimersByTimeAsync(31_000); },
        },
      );
      expect(outcome).toBe('dispatched');
      if (mode === 'live') expect(sendWorkerInputMock).toHaveBeenCalledOnce();
      else expect(forkWorkerMock).toHaveBeenCalledOnce();
      const ds = existing ?? [...active.values()][0]!;
      expect(turnDispatchedAt(ds, turnId)).toBe(startedAt + 31_000);
      ds.worker = { killed: false } as any;
      ds.workerGeneration = 1;
      const open = () => scheduledTaskTurnOpen(ds, 'task0001', Date.now(), id => turnDispatchedAt(ds, id));
      expect(open()).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(open()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('live injection carries the creator identity in OPTS (sendWorkerInput never reads the payload)', async () => {
    // sendWorkerInput reads trustedCaller from its 4th argument only; forkWorker
    // reads payload ?? opts. Putting the identity on the payload type-checks and
    // is then silently dropped — and this is the path every recurring fire after
    // the first one takes, so the bug would read as "worked once, then quietly
    // ran without identity".
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      ownerOpenId: 'ou_creator',
      ownerUnionId: 'on_creator',
    }), active, refreshCliVersion);

    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][3]).toEqual({
      trustedCaller: {
        requestUserOpenId: 'ou_creator',
        requestUserUnionId: 'on_creator',
        requestLarkAppId: APP,
        senderType: 'user',
        source: 'schedule_creator',
        taskId: 'task0001',
      },
    });
  });

  it('live injection passes no identity when the task has no creator union_id', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(baseTask({
      rootMessageId: ROOT,
      scope: 'thread',
      ownerOpenId: 'ou_creator',
    }), active, refreshCliVersion);

    // Byte-for-byte the pre-change behaviour for legacy/bot-created tasks.
    expect(sendWorkerInputMock.mock.calls[0][3]).toEqual({});
  });

  it('loud continuation appends per-fire context to the injected and remembered prompt', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    const task = baseTask({ rootMessageId: ROOT, scope: 'thread' });
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(task, active, refreshCliVersion, '本次重点检查数据库连接池');

    const effectivePrompt = '检查服务状态，挂了才报警\n\n本次重点检查数据库连接池';
    const injected = sendWorkerInputMock.mock.calls[0][1];
    const content = typeof injected === 'string' ? injected : injected.content;
    expect(content).toContain(effectivePrompt);
    expect(content).not.toContain('<botmux_silent_schedule');
    expect(existing.lastUserPrompt).toBe(task.prompt);
    expect(existing.session.lastUserPrompt).toBe(task.prompt);
    expect(existing.lastCliInput).toContain(effectivePrompt);
    expect(task.prompt).toBe('检查服务状态，挂了才报警');
  });

  it('silent continuation appends per-fire context while retaining the silent hint', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
      '本次无异常时保持静默',
    );

    const effectivePrompt = '检查服务状态，挂了才报警\n\n本次无异常时保持静默';
    const injected = sendWorkerInputMock.mock.calls[0][1];
    const content = typeof injected === 'string' ? injected : injected.content;
    expect(content).toContain('<botmux_silent_schedule');
    expect(content).toContain(effectivePrompt);
    expect(existing.lastUserPrompt).toBe('检查服务状态，挂了才报警');
    expect(existing.session.lastUserPrompt).toBe('检查服务状态，挂了才报警');
    expect(existing.lastCliInput).toContain(effectivePrompt);
  });

  it('riff-backed claude-code session: scheduled fire stays inline（锁 sessionBackendType 传参）', async () => {
    // review 要求：executeScheduledTask → buildFollowUpCliInput 必须传 sessionBackendType。
    // 删掉该实参，旧代码（&& 短路）会让 riff 会话误进 hook 模式（reminder 不在 PTY 文本里，
    // 远端又读不到 sidecar → reminder 丢失）。preflight 已 mock 为 true，唯一拦它的就是 riff 白名单。
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.session.cliId = 'claude-code';
    existing.session.backendType = 'riff' as never;
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);

    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const injected = sendWorkerInputMock.mock.calls[0][1];
    const content = typeof injected === 'string' ? injected : injected.content;
    // riff 后端没有本地 hook 进程 → 必须 inline（reminder 在 PTY 文本里）
    expect(content).toContain('<botmux_reminder>');
  });

  it('local-backend claude-code session: scheduled fire 默认走 hook 模式（锁 sessionBackendType 传参）', async () => {
    // 与上一条互补：本地后端（pty）默认走 hook 模式（reminder 不在 PTY 文本里）。
    // 若有人删掉 executeScheduledTask 里的 sessionBackendType 实参，B3 fail-closed 会把
    // undefined 判为非本地 → 强制 inline → reminder 出现在 PTY 文本里 → 本测试失败。
    try {
      const active = new Map<string, DaemonSession>();
      const existing = liveSession('idle');
      existing.session.cliId = 'claude-code';
      existing.session.backendType = 'tmux' as never;
      existing.initConfig = { cliId: 'claude-code', backendType: 'tmux' } as DaemonSession['initConfig'];
      active.set(sessionKey(ROOT, APP), existing);
      getActiveSessionsRegistryMock.mockReturnValue(active);

      await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);

      expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
      const injected = sendWorkerInputMock.mock.calls[0][1];
      const content = typeof injected === 'string' ? injected : injected.content;
      // 本地后端默认 hook 模式：reminder 进 sidecar，PTY 文本里没有
      expect(content).not.toContain('<botmux_reminder>');
      // #794 后续：hook 模式连 <user_message> 外壳也剥掉，PTY 文本只剩正文
      expect(content).not.toContain('<user_message>');
    } finally {
      getActiveSessionsRegistryMock.mockReturnValue(null);
    }
  });

  it('fresh scheduled claude-code session: uses hook opening without <user_message> and preserves trustedCaller', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ scope: 'thread', silent: false, ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator' }),
      active,
      refreshCliVersion,
    );
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const payload = forkWorkerMock.mock.calls[0][1] as {
      content: string;
      trustedCaller?: { requestUserOpenId?: string; requestUserUnionId?: string; source?: string };
    };
    expect(payload.content).not.toContain('<user_message>');
    expect(payload.content).toContain('检查服务状态');
    expect(payload.trustedCaller).toMatchObject({
      requestUserOpenId: 'ou_creator',
      requestUserUnionId: 'on_creator',
      source: 'schedule_creator',
    });
  });

  it('parks an automatic occurrence before notifying a busy owner and delivers once after settlement', async () => {
    const existing = liveSession('working');
    const active = new Map([[sessionKey(ROOT, APP), existing]]);
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT });
    const runtime = { trigger: 'scheduler' as const, runId: 'run1',
      turnId: 'schedule:task0001:11111111-2222-3333-4444-555555555555' };
    existing.session.codexAppDispatchLedger = [{ turnId: 'om_user', dispatchId: 'active' } as any];
    const fire = () => executeScheduledTask(task, active, refreshCliVersion, undefined, runtime);
    await expect(fire()).resolves.toBe('deferred');
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(existing.session.codexAppDispatchLedger?.[0].turnId).toBe('om_user');
    existing.session.codexAppDispatchLedger = [];
    await fire();
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][2]).toBe(runtime.turnId);
    expect(replyMessageMock).toHaveBeenCalledTimes(1);
  });

  it('reuses the banner identity if a human arrives while preparing the scheduled principal', async () => {
    const existing = liveSession('idle');
    const active = new Map([[sessionKey(ROOT, APP), existing]]);
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT });
    const runtime = { trigger: 'scheduler' as const, runId: 'run1',
      turnId: 'schedule:task0001:11111111-2222-3333-4444-555555555555',
      prepareTurnIdentity: vi.fn().mockImplementationOnce(async () => {
        existing.session.codexAppDispatchLedger = [{ turnId: 'om_user', dispatchId: 'active' } as any];
      }) };
    const fire = () => executeScheduledTask(task, active, refreshCliVersion, undefined, runtime);
    await expect(fire()).resolves.toBe('deferred');
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    existing.session.codexAppDispatchLedger = [];
    await fire();
    const ids = replyMessageMock.mock.calls.map(call => (call as unknown[])[5]);
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
  });

  it('hides automatic follow-up bubbles without suppressing the final answer or human turns', async () => {
    const existing = liveSession('idle');
    const active = new Map([[sessionKey(ROOT, APP), existing]]);
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 1 } });
    const turnId = 'schedule:task0001:11111111-2222-3333-4444-555555555555';
    await executeScheduledTask(task, active, refreshCliVersion, undefined,
      { trigger: 'scheduler', runId: 'run1', turnId });
    expect(existing.session.hiddenThinkingTurns).toEqual([turnId]);
    expect(existing.session.scheduledRun?.silent).toBe(false);
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
  });

  it('restores progress feedback when a deferred automatic turn is retried as dashboard', async () => {
    const existing = liveSession('idle');
    const active = new Map([[sessionKey(ROOT, APP), existing]]);
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 1 } });
    const turnId = 'schedule:task0001:11111111-2222-3333-4444-555555555555';
    // Automatic attempt: the hide marker is recorded before durable admission
    // is refused, so the run parks with the marker left on the live session.
    const auto = { trigger: 'scheduler' as const, runId: 'run-isolation', turnId, onBeforeDispatch: () => false };
    await expect(executeScheduledTask(task, active, refreshCliVersion, undefined, auto)).resolves.toBe('deferred');
    expect(existing.session.hiddenThinkingTurns).toEqual([turnId]);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    // A manual/dashboard retry reuses the same runId/turnId but must be loud
    // again: the sticky marker is removed before the worker receives input.
    const manual = { trigger: 'dashboard' as const, runId: 'run-isolation', turnId };
    await executeScheduledTask(task, active, refreshCliVersion, undefined, manual);
    expect(existing.session.hiddenThinkingTurns ?? []).not.toContain(turnId);
    expect(replyMessageMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
  });

  it('clears the hide marker on a dashboard resume of a staged same-turn candidate', async () => {
    const turnId = 'schedule:task0001:33333333-4444-5555-6666-777777777777';
    const runId = 'run-staged-isolation';
    const existing = liveSession('idle');
    existing.initialStartPending = true;
    existing.session.hiddenThinkingTurns = [turnId];
    existing.session.scheduledRun = { taskId: 'task0001', runId, turnId, trigger: 'scheduler', silent: false } as any;
    const active = new Map([[sessionKey(ROOT, APP), existing]]);
    const task = baseTask({ scope: 'thread', rootMessageId: ROOT, untilDone: { status: 'open', attempts: 1 } });
    // Manual/dashboard retry reuses the staged candidate's run/turn.
    await executeScheduledTask(task, active, refreshCliVersion, undefined,
      { trigger: 'dashboard', runId, turnId, onBeforeDispatch: () => true });
    expect(existing.session.hiddenThinkingTurns ?? []).not.toContain(turnId);
    expect(existing.initialStartPending).toBe(false);
    expect(forkWorkerMock).toHaveBeenCalledOnce();
    expect(forkWorkerMock.mock.calls[0]?.[2]).toBe(turnId);
  });

  it('busy session: arms only the queued scheduled turn without hushing the user turn', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('working');
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);

    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const turnId = sendWorkerInputMock.mock.calls[0][2];
    expect(existing.silentScheduledTurns?.has(turnId)).toBe(true);
    expect(existing.silentScheduledTurns?.has('normal-user-turn')).toBe(false);
  });

  it('cold-resumes the registered worker-less session instead of losing the scheduled turn to CAS', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.worker = null;
    existing.workerPort = null;
    existing.workerToken = null;
    existing.session.suspendedColdResume = true;
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
    );

    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(active.get(sessionKey(ROOT, APP))).toBe(existing);
    expect(store.size).toBe(1);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, input, options] = forkWorkerMock.mock.calls[0];
    expect(typeof input === 'string' ? input : input.content).toContain('检查服务状态，挂了才报警');
    expect(options.resume).toBe(true);
    expect(options.turnId).toMatch(/^schedule:task0001:/);
    expect(existing.silentScheduledTurns?.has(options.turnId)).toBe(true);
  });

  it.each(['live', 'cold'] as const)('keeps recovery-card suppression across a silent %s continuation', async mode => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.suppressRecoveryCard = true;
    if (mode === 'cold') {
      existing.worker = null;
      existing.workerPort = null;
      existing.workerToken = null;
      existing.session.suspendedColdResume = true;
    }
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
    );

    expect(existing.suppressRecoveryCard).toBe(true);
    expect(existing.silentScheduledTurns?.size).toBe(1);
  });

  it('clears recovery-card suppression for a loud scheduled continuation (control)', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.suppressRecoveryCard = true;
    active.set(sessionKey(ROOT, APP), existing);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: false }),
      active,
      refreshCliVersion,
    );

    expect(existing.suppressRecoveryCard).toBeUndefined();
  });

  it('falls back from a rejected live injection by re-forking the same registered session', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    active.set(sessionKey(ROOT, APP), existing);
    sendWorkerInputMock.mockReturnValueOnce(false);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
    );

    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(active.get(sessionKey(ROOT, APP))).toBe(existing);
    expect(store.size).toBe(1);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, , options] = forkWorkerMock.mock.calls[0];
    expect(options.resume).toBe(true);
    expect(options.turnId).toMatch(/^schedule:task0001:/);
    expect(existing.silentScheduledTurns?.has(options.turnId)).toBe(true);
  });

  it('fails visibly instead of consuming a parked dashboard task', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.worker = null;
    existing.workerPort = null;
    existing.workerToken = null;
    existing.hasHistory = false;
    existing.session.queued = true;
    existing.session.queuedPrompt = '用户排进待办池的任务';
    active.set(sessionKey(ROOT, APP), existing);

    await expect(executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
    )).rejects.toThrow(/queued|parked|待办池/i);

    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.get(sessionKey(ROOT, APP))).toBe(existing);
    expect(existing.session.queued).toBe(true);
    expect(existing.session.queuedPrompt).toBe('用户排进待办池的任务');
    expect(store.size).toBe(1);
  });

  it('fails visibly instead of forking a pending repo/worktree setup', async () => {
    const active = new Map<string, DaemonSession>();
    const existing = liveSession('idle');
    existing.worker = null;
    existing.workerPort = null;
    existing.workerToken = null;
    existing.hasHistory = false;
    existing.pendingRepo = true;
    existing.worktreeCreating = true;
    existing.pendingPrompt = '等待 worktree 后执行的首轮';
    active.set(sessionKey(ROOT, APP), existing);

    await expect(executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active,
      refreshCliVersion,
    )).rejects.toThrow(/pending|setup|repo|worktree/i);

    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.get(sessionKey(ROOT, APP))).toBe(existing);
    expect(existing.pendingRepo).toBe(true);
    expect(existing.worktreeCreating).toBe(true);
    expect(existing.pendingPrompt).toBe('等待 worktree 后执行的首轮');
  });
});

describe('executeScheduledTask — registration rejection', () => {
  it.each([false, true])('closes an unregistered candidate when identity preparation rejects (silent=%s)', async silent => {
    const active = new Map<string, DaemonSession>();
    const failure = new Error('schedule authority state is paused; refusing identity');
    const task = baseTask({ rootMessageId: ROOT, scope: 'thread', silent });
    await expect(executeScheduledTask(task, active, refreshCliVersion, undefined, {
      prepareTurnIdentity: async ds => {
        expect([...active.values()]).not.toContain(ds);
        throw failure;
      },
    })).rejects.toBe(failure);

    expect(active.size).toBe(0);
    expect(sessionStoreCloseMock).toHaveBeenCalledWith('sess-1');
    expect(store.get('sess-1')?.status).toBe('closed');
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();

    // A later authorized fire must not be blocked by initialStartPending on
    // the rejected candidate's old active registration.
    await executeScheduledTask(task, active, refreshCliVersion);
    expect(forkWorkerMock).toHaveBeenCalledOnce();
    expect([...active.values()][0].session.sessionId).toBe('sess-2');
  });

  it('preserves a concurrent registration winner when candidate identity preparation rejects', async () => {
    const active = new Map<string, DaemonSession>();
    const winner = { session: { sessionId: 'sess-winner', status: 'active' } } as DaemonSession;
    await expect(executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active, refreshCliVersion, undefined, {
        prepareTurnIdentity: async () => {
          active.set(sessionKey(ROOT, APP), winner);
          throw new Error('revoked');
        },
      },
    )).rejects.toThrow('revoked');
    expect(active.get(sessionKey(ROOT, APP))).toBe(winner);
    expect(sessionStoreCloseMock).toHaveBeenCalledWith('sess-1');
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });

  it('throws after closing the rejected candidate instead of reporting a false success', async () => {
    const active = new Map<string, DaemonSession>();
    const winner: DaemonSession = {
      session: {
        sessionId: 'sess-registration-winner',
        chatId: CHAT,
        rootMessageId: 'om_banner_123',
        title: 'winner',
        status: 'active',
        createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      },
      worker: null,
      workerPort: null,
      workerToken: null,
      larkAppId: APP,
      chatId: CHAT,
      chatType: 'group',
      scope: 'thread',
      spawnedAt: 0,
      cliVersion: 'test-cli-v1',
      lastMessageAt: 0,
      hasHistory: false,
      workingDir: '/tmp',
    };
    active.set(sessionKey('om_banner_123', APP), winner);

    await expect(executeScheduledTask(
      baseTask({ executionPosition: 'new-topic', silent: false }),
      active,
      refreshCliVersion,
    )).rejects.toThrow(/registration|active session|注册/i);

    expect(active.get(sessionKey('om_banner_123', APP))).toBe(winner);
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });
});

describe('silent scheduled turn lifecycle', () => {
  it('a queued real CLI input does not clear the exact silent turn marker', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion);
    const ds = active.get(sessionKey(ROOT, APP))!;
    const turnId = forkedTurnId();
    expect(ds.silentScheduledTurns?.has(turnId)).toBe(true);

    rememberLastCliInput(ds, '真实用户消息', '真实用户消息', 'om_user');
    expect(ds.silentScheduledTurns?.has(turnId)).toBe(true);
  });
});

describe('executeScheduledTask — explicit position wins over a retained root', () => {
  it('loud chat-scope task posts at top level even when it retains an old topic root', async () => {
    getChatModeMock.mockResolvedValue('topic');
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ scope: 'chat', rootMessageId: ROOT }), active, refreshCliVersion);

    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const ds = active.get(sessionKey('om_banner_123', APP))!;
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('thread'); // topic-group top-level message is its own topic root
    expect(ds.session.rootMessageId).toBe('om_banner_123');
    expect(active.get(sessionKey(ROOT, APP))).toBeUndefined();
  });

  it('silent chat-scope task ignores the retained root and remains truly top-level/chat-scoped', async () => {
    getChatModeMock.mockResolvedValue('topic');
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ scope: 'chat', rootMessageId: ROOT, silent: true }), active, refreshCliVersion);

    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    const ds = active.get(sessionKey(CHAT, APP))!;
    expect(ds.scope).toBe('chat');
    expect(ds.silentScheduledTurns?.has(forkedTurnId())).toBe(true);
    expect(active.get(sessionKey(ROOT, APP))).toBeUndefined();
  });
});

describe('executeScheduledTask — per-task model / reasoning effort', () => {
  // ScheduledTask.model is fresh-spawn only: it can only be applied by a fire
  // that starts a CLI process, because that is when the flag is passed.
  const cliOf = (id: string) => { (BOT.config as { cliId: string }).cliId = id; };
  const botConfig = BOT.config as any;

  beforeEach(() => {
    cliOf('codex');
    delete botConfig.model;
    delete botConfig.groupDefaultModels;
    delete botConfig.codexModelRoute;
    delete botConfig.codexRpcInput;
    delete botConfig.customModelsOnly;
    delete botConfig.customModels;
  });
  afterEach(() => {
    cliOf('claude-code');
    delete botConfig.model;
    delete botConfig.groupDefaultModels;
    delete botConfig.codexModelRoute;
    delete botConfig.codexRpcInput;
    delete botConfig.customModelsOnly;
    delete botConfig.customModels;
  });

  it('a fresh session carries the task model as an in-memory spawn override', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', model: 'gpt-5.6-sol', reasoningEffort: 'ultra' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.spawnModelOverride).toBe('gpt-5.6-sol');
    // Never persisted: a stored model would outrank the bot's configured one on
    // every later resume of this session (resolveSessionLaunchModel rule 1).
    expect(ds.session.model).toBeUndefined();
    // Effort is not re-resolved per spawn, so it does ride on the record.
    expect(ds.session.reasoningEffort).toBe('ultra');
    expect(store.get(ds.session.sessionId)?.reasoningEffort).toBe('ultra');
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('control: a task without an override leaves the bot configuration alone', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(baseTask({ rootMessageId: ROOT, scope: 'thread' }), active, refreshCliVersion);

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.spawnModelOverride).toBeUndefined();
    expect(ds.session.reasoningEffort).toBeUndefined();
  });

  it('drops an effort the pinned model does not offer, still spawns with the model', async () => {
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', model: 'gpt-5.5', reasoningEffort: 'ultra' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.spawnModelOverride).toBe('gpt-5.5');
    expect(ds.session.reasoningEffort).toBeUndefined();
    // Degraded, never skipped.
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('validates an effort-only override against the actual thread group default', async () => {
    cliOf('antigravity');
    botConfig.model = 'gemini-3-pro';
    botConfig.groupDefaultModels = { [CHAT]: { antigravity: 'gemini-helium-low' } };
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', reasoningEffort: 'high' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.session.reasoningEffort).toBeUndefined();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('keeps an effort accepted by the group base model when the bot model encodes a tier', async () => {
    cliOf('antigravity');
    botConfig.model = 'gemini-helium-low';
    botConfig.groupDefaultModels = { [CHAT]: { antigravity: 'gemini-3-pro' } };
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', reasoningEffort: 'high' }),
      active, refreshCliVersion,
    );

    expect(active.get(sessionKey(ROOT, APP))?.session.reasoningEffort).toBe('high');
  });

  it('uses the group default for a loud new-topic seed but not for a silent deferred session', async () => {
    cliOf('antigravity');
    botConfig.model = 'gemini-3-pro';
    botConfig.groupDefaultModels = { [CHAT]: { antigravity: 'gemini-helium-low' } };

    const loud = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ executionPosition: 'new-topic', silent: false, reasoningEffort: 'high' }),
      loud, refreshCliVersion,
    );
    const loudDs = loud.get(sessionKey('om_banner_123', APP))!;
    expect(loudDs.scope).toBe('thread');
    expect(loudDs.session.reasoningEffort).toBeUndefined();

    const silent = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ executionPosition: 'new-topic', silent: true, reasoningEffort: 'high' }),
      silent, refreshCliVersion,
    );
    const silentDs = [...silent.values()][0]!;
    expect(silentDs.scope).toBe('chat');
    expect(silentDs.session.reasoningEffort).toBe('high');
  });

  it.each([
    { initial: 'gemini-3-pro', changed: 'gemini-helium-low', expected: undefined },
    { initial: 'gemini-helium-low', changed: 'gemini-3-pro', expected: 'high' },
  ])('settles effort from the post-lock session snapshot: $initial -> $changed', async ({ initial, changed, expected }) => {
    cliOf('antigravity');
    botConfig.model = 'gemini-3-pro';
    botConfig.groupDefaultModels = { [CHAT]: { antigravity: initial } };
    vi.mocked(withActiveSessionKeyLock).mockImplementationOnce(async (_map, _key, action) => {
      botConfig.groupDefaultModels = { [CHAT]: { antigravity: changed } };
      return action();
    });
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', reasoningEffort: 'high' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.session.groupDefaultModels).toEqual({ antigravity: changed });
    expect(ds.session.reasoningEffort).toBe(expected);
  });

  it('validates effort against the Codex defaultTasks routed backup model', async () => {
    cliOf('codex');
    botConfig.model = 'gpt-6.2-sol';
    botConfig.codexRpcInput = false;
    botConfig.customModelsOnly = true;
    botConfig.customModels = ['gpt-6.2-sol', 'gpt-5.6-sol'];
    botConfig.codexModelRoute = {
      model: 'gpt-5.5', defaultTasks: ['task0001'], excludeChats: [], excludeKeywords: [],
    };
    botConfig.groupDefaultModels = { [CHAT]: { codex: 'gpt-5.6-sol' } };
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', reasoningEffort: 'ultra' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.session.codexRouteTaskId).toBe('task0001');
    // Group model gpt-5.6-sol accepts ultra, but the launch route rewrites to
    // gpt-5.5, which does not: the schedule intent is dropped with a warning.
    expect(ds.session.reasoningEffort).toBeUndefined();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('keeps effort supported by the routed backup even when the group model lacks it', async () => {
    cliOf('codex');
    botConfig.model = 'gpt-6.2-sol';
    botConfig.codexRpcInput = false;
    botConfig.customModelsOnly = true;
    // The backup alternate must stay outside the custom-model allowlist.
    botConfig.customModels = ['gpt-5.5'];
    botConfig.codexModelRoute = {
      model: 'gpt-5.6-sol', defaultTasks: ['task0001'], excludeChats: [], excludeKeywords: [],
    };
    botConfig.groupDefaultModels = { [CHAT]: { codex: 'gpt-5.5' } };
    const active = new Map<string, DaemonSession>();

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', reasoningEffort: 'ultra' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.session.codexRouteTaskId).toBe('task0001');
    expect(ds.session.reasoningEffort).toBe('ultra');
  });

  it('drops both when the bot now runs a CLI without the override contract', async () => {
    cliOf('opencode');
    const active = new Map<string, DaemonSession>();
    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', model: 'gpt-5.6-sol', reasoningEffort: 'high' }),
      active, refreshCliVersion,
    );

    const ds = active.get(sessionKey(ROOT, APP))!;
    expect(ds.spawnModelOverride).toBeUndefined();
    expect(ds.session.reasoningEffort).toBeUndefined();
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('a fire that reuses this task’s session still injects, without touching its model', async () => {
    const session: Session = {
      sessionId: 'sess-live-model', chatId: CHAT, rootMessageId: ROOT, title: 'live',
      status: 'active', createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      model: 'gpt-5.2',
    };
    store.set(session.sessionId, session);
    const existing: DaemonSession = {
      session,
      worker: { killed: false, send: vi.fn() } as any,
      workerPort: 1234, workerToken: 'tok',
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp', lastScreenStatus: 'idle',
    };
    const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);

    await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', model: 'gpt-5.6-sol', reasoningEffort: 'ultra' }),
      active, refreshCliVersion,
    );

    // The turn is delivered, not refused — the running process just keeps the
    // model it started with.
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(existing.spawnModelOverride).toBeUndefined();
    expect(existing.session.model).toBe('gpt-5.2');
    expect(existing.session.reasoningEffort).toBeUndefined();
  });
});

describe('foldable dispatch excludes task-position sessions', () => {
  function row(overrides: Partial<Session>): Session {
    return {
      sessionId: `sess-fold-${Math.random().toString(36).slice(2)}`,
      chatId: CHAT,
      rootMessageId: CHAT,
      title: 'row',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      scope: 'chat',
      larkAppId: APP,
      ...overrides,
    } as Session;
  }

  const deps = {
    targetChatId: CHAT,
    outboundMode: { mode: 'chat' } as any,
    resolveMode: vi.fn(() => 'shared' as const),
    resolveChatMode: vi.fn(async () => 'group' as const),
  };

  it('excludes the hidden task-anchor chat session and the promoted thread session, keeps a normal chat peer foldable', async () => {
    const hidden = row({
      rootMessageId: 'schedule-task:task0001',
      deferredScheduleRun: {
        taskId: 'task0001',
        turnId: 'schedule:task0001:t1',
        routingAnchor: 'schedule-task:task0001',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const promoted = row({
      scope: 'thread',
      rootMessageId: 'om_task_real',
    });
    const ordinary = row({ sessionId: 'sess-ordinary', rootMessageId: CHAT });
    const otherApp = row({ sessionId: 'sess-other-app', larkAppId: 'cli_other_app' });

    const foldable = await foldableChatSessionAppIds({ sessions: [hidden, promoted, ordinary, otherApp], ...deps });
    expect([...foldable].sort()).toEqual([APP, 'cli_other_app']);
  });
});

// ── task-position promotion: daemon settlement races + restart recovery ──────
import { withActiveSessionKeyLock } from '../src/core/worker-pool.js';

function hiddenTaskDs(overrides: Partial<Session> = {}): DaemonSession {
  const session: Session = {
    sessionId: 'sess-task-hidden',
    chatId: CHAT,
    rootMessageId: 'schedule-task:task0001',
    title: 'hidden task topic',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    scope: 'chat',
    larkAppId: APP,
    deferredScheduleRun: {
      taskId: 'task0001',
      turnId: 'schedule:task0001:turn1',
      routingAnchor: 'schedule-task:task0001',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    ...overrides,
  };
  store.set(session.sessionId, session);
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP,
    chatId: CHAT,
    chatType: 'group',
    scope: 'chat',
    spawnedAt: 0,
    cliVersion: 'test-cli-v1',
    lastMessageAt: 0,
    hasHistory: true,
    workingDir: '/tmp',
  };
}

const flush = (ticks = 5) => Array.from({ length: ticks }, () => Promise.resolve()).reduce((p, fn) => p.then(fn), Promise.resolve());
const settle = (p: Promise<unknown>) => Promise.race([p.then(() => 'settled' as const), Promise.resolve().then(() => 'pending' as const)]);

describe('task-position promotion on materialization (daemon)', () => {
  beforeEach(() => {
    daemonActiveSessions.clear();
  });

  it('promotes the virtual slot to the real om_ key and writes the root back to the task', async () => {
    baseTask({ executionPosition: 'task' });
    const ds = hiddenTaskDs();
    daemonActiveSessions.set(sessionKey('schedule-task:task0001', APP), ds);
    // Production precondition: settleDeferredScheduleRun's reconcile already
    // wrote the real root + aliases onto the session before promotion.
    ds.session.rootMessageId = 'om_task_real';

    const result = await promoteTaskPositionSession(daemonActiveSessions, ds, 'om_task_real');

    expect(result).toBe('promoted');
    expect(daemonActiveSessions.has(sessionKey('schedule-task:task0001', APP))).toBe(false);
    expect(daemonActiveSessions.get(sessionKey('om_task_real', APP))).toBe(ds);
    expect(ds.session.deferredScheduleRun).toBeUndefined();
    expect(ds.session.scope).toBe('thread');
    expect(ds.scope).toBe('thread');
    expect(ds.session.rootMessageId).toBe('om_task_real');
    expect(scheduleStoreUpdateTaskMock).toHaveBeenCalledWith(
      'task0001',
      { rootMessageId: 'om_task_real' },
      APP,
    );
  });

  it('is a no-op for a new-topic (schedule-run) deferred session', async () => {
    const ds = hiddenTaskDs();
    ds.session.deferredScheduleRun = {
      taskId: 'task0001',
      turnId: 'schedule:task0001:turn1',
      routingAnchor: 'schedule-run:task0001:turn1',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    ds.session.rootMessageId = 'schedule-run:task0001:turn1';

    const result = await promoteTaskPositionSession(daemonActiveSessions, ds, 'om_banner_123');

    expect(result).toBe('not_task_position');
    expect(scheduleStoreUpdateTaskMock).not.toHaveBeenCalled();
  });

  it('race: a contender that registered the real om_ key first keeps it; promotion aborts the map move', async () => {
    const ds = hiddenTaskDs();
    daemonActiveSessions.set(sessionKey('schedule-task:task0001', APP), ds);
    const occupant = hiddenTaskDs({ sessionId: 'sess-occupant' });
    const virtualKey = sessionKey('schedule-task:task0001', APP);
    const realKey = sessionKey('om_task_real', APP);

    let releaseReal!: () => void;
    const realGate = new Promise<void>((resolve) => { releaseReal = resolve; });
    // Hold the real-key lock and register the occupant INSIDE that critical
    // section — the exact window production's occupant guard covers.
    const contenderDone = withActiveSessionKeyLock(daemonActiveSessions, realKey, async () => {
      daemonActiveSessions.set(realKey, occupant);
      await realGate;
    });

    const promoted = promoteTaskPositionSession(daemonActiveSessions, ds, 'om_task_real');
    await flush();
    // The delay must bite INSIDE the real race window: promotion is queued behind
    // the contender at the real-key lock, not already rejected/finished.
    expect(await settle(promoted)).toBe('pending');

    releaseReal();
    await contenderDone;
    const result = await promoted;

    expect(result).toBe('real_key_occupied');
    expect(daemonActiveSessions.get(realKey)).toBe(occupant);
    expect(daemonActiveSessions.get(virtualKey)).toBe(ds);
    // Aborted promotion must be all-or-nothing: the task row, deferred marker
    // and chat scope are untouched.
    expect(scheduleStoreUpdateTaskMock).not.toHaveBeenCalled();
    expect(ds.session.deferredScheduleRun?.routingAnchor).toBe('schedule-task:task0001');
    expect(ds.session.scope).toBe('chat');
    expect(ds.scope).toBe('chat');
  });

  it('race: losing the virtual slot before commit aborts promotion without touching the real key', async () => {
    const ds = hiddenTaskDs();
    const successor = hiddenTaskDs({ sessionId: 'sess-successor' });
    daemonActiveSessions.set(sessionKey('schedule-task:task0001', APP), ds);
    const virtualKey = sessionKey('schedule-task:task0001', APP);
    const realKey = sessionKey('om_task_real', APP);

    let releaseVirtual!: () => void;
    const virtualGate = new Promise<void>((resolve) => { releaseVirtual = resolve; });
    // Hold the VIRTUAL-key lock and evict ds while holding it — the exact
    // re-registration window the identity CAS guards.
    const contenderDone = withActiveSessionKeyLock(daemonActiveSessions, virtualKey, async () => {
      daemonActiveSessions.set(virtualKey, successor);
      await virtualGate;
    });

    const promoted = promoteTaskPositionSession(daemonActiveSessions, ds, 'om_task_real');
    await flush();
    expect(await settle(promoted)).toBe('pending');

    releaseVirtual();
    await contenderDone;
    const result = await promoted;

    expect(result).toBe('virtual_lost');
    expect(daemonActiveSessions.get(virtualKey)).toBe(successor);
    expect(daemonActiveSessions.get(realKey)).toBeUndefined();
    // All-or-nothing: losing the virtual slot must not write the root back,
    // clear the marker, or flip this session to thread scope.
    expect(scheduleStoreUpdateTaskMock).not.toHaveBeenCalled();
    expect(ds.session.deferredScheduleRun?.routingAnchor).toBe('schedule-task:task0001');
    expect(ds.session.scope).toBe('chat');
    expect(ds.scope).toBe('chat');
  });
});

describe('task-position restart recovery', () => {
  beforeEach(() => {
    daemonActiveSessions.clear();
  });

  afterEach(() => {
    removeDeferredTopicBinding(config.session.dataDir, 'sess-restore-materialized');
    removeDeferredTopicBinding(config.session.dataDir, 'sess-restore-unmaterialized');
  });

  function persistedRow(sessionId: string, overrides: Partial<Session> = {}): Session {
    const session: Session = {
      sessionId,
      chatId: CHAT,
      rootMessageId: 'schedule-task:task0001',
      title: 'hidden task topic',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      scope: 'chat',
      larkAppId: APP,
      deferredScheduleRun: {
        taskId: 'task0001',
        turnId: 'schedule:task0001:turn1',
        routingAnchor: 'schedule-task:task0001',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      ...overrides,
    };
    store.set(sessionId, session);
    return session;
  }

  it('a materialized binding promotes on restore: real-key registration, root writeback, marker cleared', async () => {
    baseTask({ executionPosition: 'task' });
    const row = persistedRow('sess-restore-materialized');
    writeDeferredTopicBinding(config.session.dataDir, {
      sessionId: row.sessionId,
      turnId: 'schedule:task0001:turn1',
      chatId: CHAT,
      larkAppId: APP,
      routingAnchor: 'schedule-task:task0001',
      rootMessageId: 'om_real_restore',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await restoreActiveSessions(daemonActiveSessions);

    expect(scheduleStoreUpdateTaskMock).toHaveBeenCalledWith(
      'task0001',
      { rootMessageId: 'om_real_restore' },
      APP,
    );
    const ds = daemonActiveSessions.get(sessionKey('om_real_restore', APP));
    expect(ds).toBeTruthy();
    expect(ds.scope).toBe('thread');
    expect(ds.session.scope).toBe('thread');
    expect(ds.session.deferredScheduleRun).toBeUndefined();
    expect(ds.session.rootMessageId).toBe('om_real_restore');
    expect(daemonActiveSessions.has(sessionKey('schedule-task:task0001', APP))).toBe(false);
  });

  it('an unmaterialized hidden task run is closed on restart, never resurrected at the virtual anchor', async () => {
    persistedRow('sess-restore-unmaterialized');
    // Deliberately NO binding file: restart cannot prove a visible conversation.

    await restoreActiveSessions(daemonActiveSessions);

    expect(sessionStoreCloseMock).toHaveBeenCalledWith('sess-restore-unmaterialized');
    expect(daemonActiveSessions.size).toBe(0);
  });
});

import * as realScheduler from '../src/core/scheduler.js';
import { cancelPreReadyScheduledWorkers } from '../src/core/deferred-schedule-settlement.js';
describe('independent PR2 round2 schedule admission', () => {
  it('does not fork when the production dispatch marker returns false', async () => {
    const active = new Map<string, DaemonSession>();
    let persisted: boolean | undefined;
    const outcome = await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
      active, refreshCliVersion, undefined,
      {
        runId: 'run-not-owned', turnId: 'schedule:task0001:stable',
        // Exact daemon callback shape: the durable result is returned, and a
        // failed/no-longer-owned write must abort the external send.
        onBeforeDispatch: turnId => {
          persisted = realScheduler.markDeferredTargetDispatching(
            'task0001', 'run-not-owned', CHAT, turnId, APP,
          );
          return persisted;
        },
      },
    );
    expect(persisted).toBe(false);
    expect(outcome).toBe('deferred');
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
  });

  it('rolls back a fresh placeholder when durable admission is refused', async () => {
    const active = new Map<string, DaemonSession>();
    const runtime = {
      runId: 'run-rollback', turnId: 'schedule:task0001:rollback',
      onBeforeDispatch: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
    };
    expect(await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion, undefined, runtime,
    )).toBe('deferred');
    expect(active.size).toBe(0);
    expect(closeSessionMock).toHaveBeenCalledOnce();
    expect(forkWorkerMock).not.toHaveBeenCalled();

    expect(await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion, undefined, runtime,
    )).toBe('dispatched');
    expect(forkWorkerMock).toHaveBeenCalledOnce();
  });

  it.each(['pause', 'remove'] as const)('does not fork an admitted placeholder after %s during the admission wait', async action => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-admission-intervention-'));
    const previousDataDir = config.session.dataDir;
    const authority = ScheduleAuthorityStore.open(root);
    const active = new Map<string, DaemonSession>();
    const runId = 'run-admission-intervention';
    const turnId = 'schedule:task0001:admission-intervention';
    let releaseAdmission!: () => void;
    let admissionStarted!: () => void;
    const admissionGate = new Promise<void>(resolve => { releaseAdmission = resolve; });
    const admitted = new Promise<void>(resolve => { admissionStarted = resolve; });
    let cancellations = 0;
    try {
      config.session.dataDir = root;
      authority.initializeApp(APP, []);
      realScheduler.setScheduleAuthorityStore(authority);
      realScheduler.setOwnerFilter(APP, true);
      realScheduler.setScheduleFailureAlert(null);
      realScheduler.setParkedRunCancellationHandler((_task, cancelledRunId) => {
        cancellations += 1;
        cancelPreReadyScheduledWorkers(active.values(), cancelledRunId, ds => {
          for (const [key, candidate] of active) if (candidate === ds) active.delete(key);
          ds.session.status = 'closed';
          closeSessionMock(ds.session.sessionId);
        }, { updateSession: vi.fn() });
      });
      const task = realScheduler.addTask({
        id: 'task0001', name: 'admission intervention', schedule: 'every 30m',
        prompt: 'check', workingDir: root, chatId: CHAT, larkAppId: APP,
        owner: { kind: 'ownerless' }, executionPosition: 'new-topic', silent: true,
      });
      authority.updateTask(APP, task.id, current => ({ ...current, lastRunId: runId, lastStatus: 'running' }));
      const claimed = authority.getRecord(APP, task.id)!.task;
      const executing = executeScheduledTask(claimed, active, refreshCliVersion, undefined, {
        runId,
        turnId,
        onBeforeDispatch: async (_turn, selected) => {
          expect(selected?.worker).toBeNull();
          expect(realScheduler.markDeferredTargetDispatching(task.id, runId, CHAT, turnId, APP)).toBe(true);
          admissionStarted();
          await admissionGate;
          return true;
        },
      });
      await admitted;
      expect(active.size).toBe(1);
      expect([...active.values()][0]?.worker).toBeNull();

      if (action === 'pause') expect(realScheduler.disableTask(task.id)).toBe(true);
      else expect(realScheduler.removeTask(task.id)).toBe(true);
      expect(cancellations).toBe(1);
      expect(forkWorkerMock).not.toHaveBeenCalled();

      releaseAdmission();
      await expect(executing).resolves.toBe('deferred');
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(active.size).toBe(0);
      if (action === 'pause') {
        const settled = realScheduler.getRuntimeTask(task.id, APP)!;
        expect(settled.lastStatus).toBe('skipped');
        expect(settled.repeat?.completed ?? 0).toBe(0);
        expect(settled.deferredRun).toBeUndefined();
      } else {
        expect(realScheduler.getRuntimeTask(task.id, APP)).toBeUndefined();
      }
    } finally {
      realScheduler.stopScheduler();
      realScheduler.setParkedRunCancellationHandler(null);
      realScheduler.setScheduleFailureAlert(null);
      realScheduler.setScheduleAuthorityStore(null);
      authority.close();
      config.session.dataDir = previousDataDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

/** Plant malformed legacy registry files at both historical locations. */
function writeBrokenTraexRegistry(traeHome: string): string[] {
  const metadata = join(traeHome, '.botmux-traex-runtime');
  const skills = join(traeHome, 'skills');
  mkdirSync(metadata, { recursive: true });
  mkdirSync(skills, { recursive: true });
  const files = [join(metadata, 'legacy-domain.json'), join(skills, '.botmux-traex-runtime.json')];
  for (const file of files) writeFileSync(file, '{broken');
  return files;
}
describe('legacy runtime residue does not block scheduling', () => {
  it('dispatches a previously parked run and leaves legacy registry bytes untouched', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-schedule-unknown-'));
    const home = join(isolated, 'home');
    const release = join(isolated, 'release');
    mkdirSync(join(home, 'skills'), { recursive: true });
    mkdirSync(release);
    const residue = writeBrokenTraexRegistry(home);
    writeFileSync(join(release, 'traex'), 'fake-executable');
    const priorHome = process.env.TRAE_HOME;
    const priorId = BOT.config.cliId;
    const priorPath = BOT.config.cliPathOverride;
    try {
      process.env.TRAE_HOME = home;
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(release, 'traex');
      const parked = baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true });
      parked.deferredRun = {
        runId: 'run-unknown', since: '2026-01-01T00:00:00.000Z', reason: 'traex_runtime',
        targets: { [CHAT]: 'waiting' }, targetTurnIds: { [CHAT]: 'schedule:task0001:unknown' },
      };
      const outcome = await executeScheduledTask(
        parked,
        new Map(), refreshCliVersion, undefined,
        { runId: 'run-unknown', turnId: 'schedule:task0001:unknown' },
      );
      expect(outcome).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
      for (const file of residue) expect(readFileSync(file, 'utf8')).toBe('{broken');
    } finally {
      if (priorHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = priorHome;
      BOT.config.cliId = priorId;
      BOT.config.cliPathOverride = priorPath;
      rmSync(isolated, { recursive: true, force: true });
    }
  });
});

describe('independent PR2 r3 deferred retry', () => {
  it('recovers the same scheduled turn after durable admission is refused once', async () => {
    const active = new Map<string, DaemonSession>();
    const t = baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true });
    const onBeforeDispatch = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const runtime = {runId:'run-retry', turnId:'schedule:task0001:retry', onBeforeDispatch};
    expect(await executeScheduledTask(t, active, refreshCliVersion, undefined, runtime)).toBe('deferred');
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(await executeScheduledTask(t, active, refreshCliVersion, undefined, runtime)).toBe('dispatched');
    expect(active.size).toBe(1);
    expect(forkWorkerMock).toHaveBeenCalledOnce();
    expect(forkedTurnId()).toBe(runtime.turnId);
  });
});

describe('per-bot legacy runtime residue', () => {
  it('dispatches through the target bot even when its legacy registry is unreadable', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-schedule-bot-domain-'));
    const targetHome = join(isolated, 'target-home');
    const ambientHome = join(isolated, 'ambient-home');
    const release = join(isolated, 'release');
    mkdirSync(join(targetHome, 'skills'), { recursive: true });
    mkdirSync(release);
    writeBrokenTraexRegistry(targetHome);
    writeFileSync(join(release, 'traex'), 'fake-executable');
    const priorHome = process.env.TRAE_HOME;
    const prior = { cliId:BOT.config.cliId, cliPathOverride:BOT.config.cliPathOverride, env:(BOT.config as any).env };
    try {
      process.env.TRAE_HOME = ambientHome;
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(release, 'traex');
      (BOT.config as any).env = {TRAE_HOME:targetHome};
      const result = await executeScheduledTask(
        baseTask({rootMessageId:ROOT, scope:'thread', silent:true}),
        new Map(), refreshCliVersion, undefined,
        {runId:'run-bot-cache', turnId:'schedule:task0001:bot-cache'},
      );
      expect(result).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      if (priorHome === undefined) delete process.env.TRAE_HOME; else process.env.TRAE_HOME = priorHome;
      Object.assign(BOT.config, prior);
      rmSync(isolated, {recursive:true, force:true});
    }
  });
});

describe('independent PR2 r4 staged payload', () => {
  it('keeps the admitted requester provenance when a staged scheduled fire retries', async () => {
    const active = new Map<string,DaemonSession>();
    const current = baseTask({rootMessageId:ROOT,scope:'thread',silent:true,ownerOpenId:'ou_creator',ownerUnionId:'on_creator',creatorLarkAppId:APP});
    const runtime = {runId:'run-provenance',turnId:'schedule:task0001:provenance',onBeforeDispatch:vi.fn().mockReturnValueOnce(false).mockReturnValue(true)};
    expect(await executeScheduledTask(current,active,refreshCliVersion,undefined,runtime)).toBe('deferred');
    expect(await executeScheduledTask(current,active,refreshCliVersion,undefined,runtime)).toBe('dispatched');
    expect(forkedPayload().trustedCaller).toEqual({requestUserOpenId:'ou_creator',requestUserUnionId:'on_creator',requestLarkAppId:APP,senderType:'user',source:'schedule_creator',taskId:current.id});
  });
});

describe('independent PR2 r7 actual session runtime classification', () => {
  it('does not block a non-TRAE retained session under a TRAE-default bot', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-reverse-domain-'));
    const targetHome = join(isolated, 'target-home');
    const release = join(isolated, 'release');
    mkdirSync(join(targetHome, 'skills'), { recursive: true });
    mkdirSync(release);
    writeBrokenTraexRegistry(targetHome);
    writeFileSync(join(release, 'traex'), 'fake-executable');
    const prior = { cliId:BOT.config.cliId, cliPathOverride:BOT.config.cliPathOverride, env:(BOT.config as any).env };
    try {
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(release, 'traex');
      (BOT.config as any).env = {TRAE_HOME:targetHome};
      // The retained session froze a non-TRAE CLI; the bot default must not
      // affect its scheduling path.
      const session: Session = {
        sessionId: 'sess-nontraex', chatId: CHAT, rootMessageId: ROOT, title: 'x',
        status: 'active', createdAt: '2026-01-01T00:00:00.000Z', cliId: 'claude-code',
      };
      store.set(session.sessionId, session);
      const existing: DaemonSession = {
        session, worker: null, workerPort: null, workerToken: null,
        larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
        spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
        hasHistory: true, workingDir: '/tmp',
      };
      const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
        active, refreshCliVersion,
      );
      expect(outcome).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      Object.assign(BOT.config, prior);
      rmSync(isolated, { recursive: true, force: true });
    }
  });
});

describe('retained TRAE scheduling uses the actual session launch', () => {
  function retainedSession(executablePath: string, live: boolean): DaemonSession {
    const session: Session = {
      sessionId: live ? 'sess-traex-live' : 'sess-traex-cold',
      chatId: CHAT, rootMessageId: ROOT, title: 'x',
      status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
      cliId: 'traex', cliPathOverride: executablePath,
      cliLaunchSnapshot: {
        version: 1, state: 'resolved', entryId: 'traex', cliId: 'traex', cliRuntime: null,
        cliPathOverride: executablePath, wrapperCli: null, cliLaunchMode: null,
        model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
      },
    };
    store.set(session.sessionId, session);
    return {
      session, worker: live ? { killed: false } as any : null, workerPort: null, workerToken: null,
      workerReady: live,
      larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread',
      spawnedAt: 0, cliVersion: 'test-cli-v1', lastMessageAt: 0,
      hasHistory: true, workingDir: '/tmp',
    };
  }

  it.each([true, false])('starts the retained session without classifying its launcher again (script=%s)', async script => {
    const isolated = mkdtempSync(join(tmpdir(), 'traex-frozen-launcher-'));
    const home = join(isolated, 'home');
    const selectedPath = join(isolated, 'selected');
    const botPath = join(isolated, 'new-default');
    mkdirSync(join(home, 'skills'), { recursive: true });
    writeBrokenTraexRegistry(home);
    writeFileSync(selectedPath, script ? '#!/bin/sh\nexec ./cli "$@"\n' : 'native');
    writeFileSync(botPath, script ? 'native' : '#!/bin/sh\n');
    const prior = { cliId: BOT.config.cliId, cliPathOverride: BOT.config.cliPathOverride, env: (BOT.config as any).env };
    try {
      BOT.config.cliId = 'traex';
      BOT.config.cliPathOverride = botPath;
      (BOT.config as any).env = { TRAE_HOME: home };
      const existing = retainedSession(selectedPath, false);
      const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion,
      );
      expect(outcome).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      Object.assign(BOT.config, prior);
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it.each([true, false])('retries the exact unsent TRAE turn after replay persistence fails (live=%s)', async live => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), 'botmux-unsent-'));
    const previous = config.session.dataDir;
    let authority = ScheduleAuthorityStore.open(root);
    try {
      config.session.dataDir = root;
      authority.initializeApp(APP, []);
      realScheduler.setScheduleAuthorityStore(authority);
      realScheduler.setOwnerFilter(APP, true);
      const task = realScheduler.addTask({
        id: 'task0001', name: 'check', schedule: 'every 30m', prompt: 'poll', workingDir: root,
        chatId: CHAT, larkAppId: APP, owner: { kind: 'ownerless' }, rootMessageId: ROOT,
        scope: 'thread', executionPosition: 'topic', silent: true,
      });
      const runId = 'run-unsent';
      const turnId = 'schedule:task0001:unsent';
      authority.updateTask(APP, task.id, row => ({ ...row, lastRunId: runId, lastStatus: 'running' }));
      const existing = retainedSession('/bin/true', live);
      existing.session.larkAppId = APP;
      rememberLastCliInput(existing, 'original', 'original', 'om_done');
      existing.currentTurnId = existing.lastTurnTerminalTurnId = 'om_done';
      existing.lastTurnTerminalStatus = 'completed';
      const active = new Map([[sessionKey(ROOT, APP), existing]]);
      const admit = () => realScheduler.markDeferredTargetDispatching(task.id, runId, CHAT, turnId, APP);
      const first = executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, undefined, {
        runId, turnId, onBeforeDispatch: () => {
          expect(admit()).toBe(true);
          vi.mocked(updateSession).mockImplementationOnce(row => {
            expect(row.lastCliInputTurnId).toBe(turnId);
            throw new Error('replay write failed');
          });
        },
      });
      await expect(first).resolves.toBe('deferred');
      expect(sendWorkerInputMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect([existing.lastCliInputTurnId, existing.session.lastCliInputTurnId]).toEqual(['om_done', 'om_done']);
      expect(existing.session.turnReplyContexts?.[turnId]).toBeUndefined();
      expect(existing.session.silentScheduleNextStep).toBeUndefined();
      authority.close();
      authority = ScheduleAuthorityStore.open(root);
      realScheduler.setScheduleAuthorityStore(authority);
      realScheduler.startScheduler();
      const parked = realScheduler.getRuntimeTask(task.id, APP)!.deferredRun!;
      expect(parked.targets[CHAT]).toBe('waiting');
      expect(parked.targetTurnIds?.[CHAT]).toBe(turnId);
      vi.setSystemTime(Date.parse(parked.retryAt!));
      const retry = realScheduler.claimDeferredRunForDispatch(task.id, runId, APP);
      if (!retry.ok) throw new Error(retry.error);
      expect(await executeScheduledTask(retry.task, active, refreshCliVersion, undefined, {
        runId, turnId, onBeforeDispatch: admit,
      })).toBe('dispatched');
      expect(sendWorkerInputMock).toHaveBeenCalledTimes(live ? 1 : 0);
      expect(forkWorkerMock).toHaveBeenCalledTimes(live ? 0 : 1);
      expect(existing.lastCliInputTurnId).toBe(turnId);
      expect(realScheduler.markDeferredTargetAccepted(task.id, runId, CHAT, turnId, APP)).toBe(true);
      expect(admit()).toBe(false);
    } finally {
      realScheduler.stopScheduler();
      realScheduler.setScheduleAuthorityStore(null);
      authority.close();
      config.session.dataDir = previous;
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])('disarms a silent continuation when durable admission is refused (live=%s)', async live => {
    const existing = retainedSession('/bin/true', live);
    existing.session.cliId = 'claude-code';
    existing.session.cliLaunchSnapshot!.cliId = 'claude-code';
    const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
    const runtime = {
      runId: `run-silent-refused-${live}`, turnId: `schedule:task0001:refused-${live}`,
      onBeforeDispatch: vi.fn(() => false),
    };
    expect(await executeScheduledTask(
      baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }), active, refreshCliVersion, undefined, runtime,
    )).toBe('deferred');
    expect(runtime.onBeforeDispatch).toHaveBeenCalled();
    expect(isSilentScheduledTurn(existing, runtime.turnId)).toBe(false);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });

  it('cold-resumes the retained session when the Bot points at another release', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-session-release-'));
    const home = join(isolated, 'home');
    const releaseA = join(isolated, 'release-a');
    const releaseB = join(isolated, 'release-b');
    mkdirSync(releaseA, { recursive: true });
    mkdirSync(releaseB, { recursive: true });
    writeFileSync(join(releaseA, 'traex'), 'release-a');
    writeFileSync(join(releaseB, 'traex'), 'release-b');
    const prior = { cliId: BOT.config.cliId, cliPathOverride: BOT.config.cliPathOverride, env: (BOT.config as any).env };
    try {
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(releaseB, 'traex');
      (BOT.config as any).env = { TRAE_HOME: home };
      writeBrokenTraexRegistry(home);

      const existing = retainedSession(join(releaseA, 'traex'), false);
      const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
        active, refreshCliVersion,
      );
      expect(outcome).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      Object.assign(BOT.config, prior);
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('injects into a live worker while leaving legacy registry bytes untouched', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-live-no-precheck-'));
    const home = join(isolated, 'home');
    const releaseA = join(isolated, 'release-a');
    const releaseB = join(isolated, 'release-b');
    mkdirSync(join(home, 'skills'), { recursive: true });
    mkdirSync(releaseA, { recursive: true });
    mkdirSync(releaseB, { recursive: true });
    writeBrokenTraexRegistry(home);
    writeFileSync(join(releaseA, 'traex'), 'release-a');
    writeFileSync(join(releaseB, 'traex'), 'release-b');
    const prior = { cliId: BOT.config.cliId, cliPathOverride: BOT.config.cliPathOverride, env: (BOT.config as any).env };
    try {
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(releaseB, 'traex');
      (BOT.config as any).env = { TRAE_HOME: home };
      const existing = retainedSession(join(releaseA, 'traex'), true);
      const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
        active, refreshCliVersion,
      );
      expect(outcome).toBe('dispatched');
      expect(sendWorkerInputMock).toHaveBeenCalledOnce();
      expect(forkWorkerMock).not.toHaveBeenCalled();
    } finally {
      Object.assign(BOT.config, prior);
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it.each([
    ['wrapperCli', (session: Session) => { session.cliLaunchSnapshot!.wrapperCli = 'gateway traex'; }],
    ['forge-traex', (session: Session) => { session.cliLaunchSnapshot!.cliLaunchMode = 'forge-traex'; }],
    ['scratch', (session: Session) => { session.sandbox = 'scratch'; }],
    ['riff', (session: Session) => { session.backendType = 'riff'; }],
    ['mojo', (session: Session) => { session.backendType = 'mojo'; }],
  ] as const)('starts with legacy runtime residue for %s', async (_label, mutate) => {
    const isolated = mkdtempSync(join(tmpdir(), 'pr2-precheck-excluded-'));
    const home = join(isolated, 'home');
    const release = join(isolated, 'release');
    mkdirSync(join(home, 'skills'), { recursive: true });
    mkdirSync(release, { recursive: true });
    writeBrokenTraexRegistry(home);
    writeFileSync(join(release, 'traex'), 'release-a');
    const prior = { cliId: BOT.config.cliId, cliPathOverride: BOT.config.cliPathOverride, env: (BOT.config as any).env };
    try {
      BOT.config.cliId = 'traex';
      (BOT.config as any).cliPathOverride = join(release, 'traex');
      (BOT.config as any).env = { TRAE_HOME: home };
      const existing = retainedSession(join(release, 'traex'), false);
      mutate(existing.session);
      const active = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), existing]]);
      const outcome = await executeScheduledTask(
        baseTask({ rootMessageId: ROOT, scope: 'thread', silent: true }),
        active, refreshCliVersion,
      );
      expect(outcome).toBe('dispatched');
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      Object.assign(BOT.config, prior);
      rmSync(isolated, { recursive: true, force: true });
    }
  });
});


describe('assistant mode without multi-user groups (assistantGroupChat off)', () => {
  const cfg = BOT.config as typeof BOT.config & { assistantMode?: boolean; assistantGroupChat?: boolean };
  const OWNER = 'ou_' + 'a'.repeat(32);
  const OTHER = 'ou_' + 'b'.repeat(32);
  const claim = () => setAssistantOwner(config.session.dataDir, APP, CHAT, OWNER, 'claimed');
  beforeEach(() => {
    cfg.assistantMode = true;
    delete cfg.assistantGroupChat;
    getChatRoutingFactsMock.mockReset();
    getChatRoutingFactsMock.mockResolvedValue({ external: false, mode: 'group' });
    listChatMemberOpenIdsMock.mockReset();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
    resolveTargetAppOpenIdMock.mockReset();
    resolveTargetAppOpenIdMock.mockResolvedValue({ status: 'definitive' });
    resolveAssistantSpawnCalls.length = 0;
  });
  afterEach(() => {
    delete cfg.assistantMode; delete cfg.assistantGroupChat;
    rmSync(assistantOwnerStorePath(config.session.dataDir, APP), { force: true });
  });
  const REFUSED = /is not a one-person group of its owner/;
  const notRefused = (e: Error) => expect(e.message).not.toMatch(REFUSED);

  it('refuses a run into a group with two people before posting anything', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER, OTHER]);
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(baseTask({}), active, refreshCliVersion)).rejects.toThrow(/multi_user/);
    expect(listChatMemberOpenIdsMock).toHaveBeenCalledWith(APP, CHAT);
    expect(sendMessageMock).not.toHaveBeenCalled(); expect(replyMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled(); expect(store.size).toBe(0);
  });

  it('refuses when the member list is empty or cannot be read', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([]);
    await expect(executeScheduledTask(baseTask({}), new Map(), refreshCliVersion)).rejects.toThrow(REFUSED);
    listChatMemberOpenIdsMock.mockRejectedValue(new Error('lark down'));
    await expect(executeScheduledTask(baseTask({}), new Map(), refreshCliVersion)).rejects.toThrow(/lookup_failed/);
    getChatRoutingFactsMock.mockRejectedValue(new Error('lark down'));
    await expect(executeScheduledTask(baseTask({}), new Map(), refreshCliVersion)).rejects.toThrow(/lookup_failed/);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('refuses an unclaimed one-person group before the banner', async () => {
    listChatMemberOpenIdsMock.mockResolvedValue([OTHER]);
    await expect(executeScheduledTask(baseTask({ silent: false }), new Map(), refreshCliVersion)).rejects.toThrow(/unclaimed/);
    expect(sendMessageMock).not.toHaveBeenCalled(); expect(replyMessageMock).not.toHaveBeenCalled();
  });

  it('refuses a one-person group whose person is not the owner, and runs when the owner is that person', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OTHER]);
    await expect(executeScheduledTask(baseTask({}), new Map(), refreshCliVersion)).rejects.toThrow(/owner_absent/);
    expect(sendMessageMock).not.toHaveBeenCalled();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER, OWNER]);
    await executeScheduledTask(baseTask({ id: 'task0003' }), new Map(), refreshCliVersion).catch(notRefused);
    expect(forkWorkerMock).toHaveBeenCalled();
  });

  it('a DM task without creatorChatId that now targets a group is checked, and spawns as a group', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER, OTHER]);
    await expect(executeScheduledTask(baseTask({ chatType: 'p2p', ownerOpenId: OTHER }), new Map(), refreshCliVersion))
      .rejects.toThrow(/multi_user/);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
    await executeScheduledTask(baseTask({ id: 'task0004', chatType: 'p2p', ownerOpenId: OWNER }), new Map(), refreshCliVersion)
      .catch(notRefused);
    expect(resolveAssistantSpawnCalls.at(-1)?.[2]).toBe('group');
  });

  it('refuses a recorded scheduled actor who is no longer the current group owner', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
    await expect(executeScheduledTask(
      baseTask({ ownerOpenId: OTHER, ownerUnionId: 'on_old', creatorLarkAppId: APP }), new Map(), refreshCliVersion,
    )).rejects.toThrow(/scheduled actor is not the current chat owner/);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('fails closed for union-only actors who map to another owner or cannot be resolved', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
    const resolutions = [
      { status: 'resolved', openId: OTHER },
      { status: 'transient' },
      { status: 'definitive' },
    ] as const;
    for (const [index, resolution] of resolutions.entries()) {
      resolveTargetAppOpenIdMock.mockResolvedValueOnce(resolution);
      await expect(executeScheduledTask(
        baseTask({ id: `task-union-${index}`, ownerOpenId: undefined, ownerUnionId: 'on_old', creatorLarkAppId: APP }),
        new Map(), refreshCliVersion,
      )).rejects.toThrow(/scheduled actor is not the current chat owner/);
    }
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('rechecks the actor after identity preparation and closes a fresh candidate on owner change', async () => {
    setAssistantOwner(config.session.dataDir, APP, CHAT, OTHER, 'claimed');
    listChatMemberOpenIdsMock.mockResolvedValue([OTHER]);
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(
      baseTask({ ownerOpenId: OTHER, ownerUnionId: 'on_old', creatorLarkAppId: APP }), active, refreshCliVersion, undefined,
      { prepareTurnIdentity: async () => {
        setAssistantOwner(config.session.dataDir, APP, CHAT, OWNER, 'claimed');
        listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
      } },
    )).rejects.toThrow(/scheduled actor is not the current chat owner/);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.size).toBe(0);
    expect(store.get('sess-1')?.status).toBe('closed');
  });

  it('rechecks schedule authority after member lookup before posting any banner', async () => {
    claim();
    let finishMembers!: (members: string[]) => void;
    listChatMemberOpenIdsMock.mockImplementation(() => new Promise<string[]>(resolve => { finishMembers = resolve; }));
    const assertExecutionCurrent = vi.fn(async () => { throw new Error('schedule paused'); });
    const running = executeScheduledTask(baseTask({}), new Map(), refreshCliVersion, undefined, { assertExecutionCurrent });
    await vi.waitFor(() => expect(listChatMemberOpenIdsMock).toHaveBeenCalledOnce());
    finishMembers([OWNER]);
    await expect(running).rejects.toThrow('schedule paused');
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(replyMessageMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('rechecks authority after the final member lookup before forking', async () => {
    claim();
    listChatMemberOpenIdsMock.mockResolvedValue([OWNER]);
    let checks = 0;
    const assertExecutionCurrent = vi.fn(async () => {
      checks++;
      if (checks === 2) throw new Error('schedule paused during final member lookup');
    });
    const active = new Map<string, DaemonSession>();
    await expect(executeScheduledTask(baseTask({}), active, refreshCliVersion, undefined, { assertExecutionCurrent }))
      .rejects.toThrow('schedule paused during final member lookup');
    expect(assertExecutionCurrent).toHaveBeenCalledTimes(2);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.size).toBe(0);
    expect(store.get('sess-1')?.status).toBe('closed');
  });

  it('a cross-chat task labelled p2p is looked up: a real DM passes, without listing members', async () => {
    getChatRoutingFactsMock.mockResolvedValue({ external: false, mode: 'p2p' });
    await executeScheduledTask(baseTask({ chatType: 'p2p', creatorChatId: 'oc_elsewhere', ownerOpenId: OWNER }), new Map(), refreshCliVersion)
      .catch(notRefused);
    expect(getChatRoutingFactsMock).toHaveBeenCalledTimes(2);
    expect(listChatMemberOpenIdsMock).not.toHaveBeenCalled();
  });

  it('a task in its own DM and a bot that allows multi-user groups need no lookup', async () => {
    await executeScheduledTask(baseTask({ chatType: 'p2p', creatorChatId: CHAT }), new Map(), refreshCliVersion)
      .catch(notRefused);
    cfg.assistantGroupChat = true;
    await executeScheduledTask(baseTask({ id: 'task0002' }), new Map(), refreshCliVersion)
      .catch(notRefused);
    expect(getChatRoutingFactsMock).not.toHaveBeenCalled();
    expect(listChatMemberOpenIdsMock).not.toHaveBeenCalled();
  });
});

describe('executeScheduledTaskWithPrecondition + executeScheduledTask — cross-run rootMessageId binding', () => {
  let root: string;
  let previousDataDir: string;
  let authority: ScheduleAuthorityStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-sched-precondition-e2e-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = join(root, 'data');
    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    authority.initializeApp(APP, []);
    realScheduler.setScheduleAuthorityStore(authority);
    realScheduler.setOwnerFilter(APP, true);
    daemonActiveSessions.clear();
  });

  afterEach(() => {
    daemonActiveSessions.clear();
    realScheduler.setScheduleAuthorityStore(null);
    authority.close();
    config.session.dataDir = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('loud task-position + Bash precondition succeeds on Run 1 and Run 2, and still blocks tampered targets/prompts', async () => {
    const task = createTaskWithOptionalPrecondition({
      name: '专属话题巡检',
      schedule: 'every 30m',
      prompt: '检查服务状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'task',
      scope: 'thread',
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    const active = new Map<string, DaemonSession>();
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });

    // Run 1: creates dedicated topic om_banner_123, persists rootMessageId, and rebinds precondition.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_banner_123');
    expect(active.get(sessionKey('om_banner_123', APP))).toBeTruthy();

    // Run 2: precondition passes with the materialized root and continues in the same dedicated topic.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);

    // Negative tamper checks: changing rootMessageId, chatId, or prompt fails closed before execution.
    const materialized = realScheduler.getRuntimeTask(task.id, APP)!;
    for (const tampered of [
      { ...materialized, rootMessageId: 'om_hijacked' },
      { ...materialized, chatId: 'oc_other_chat' },
      { ...materialized, prompt: 'tampered prompt' },
    ]) {
      const blocked = vi.fn(async () => undefined);
      await expect(executeScheduledTaskWithPrecondition(tampered, APP, blocked))
        .rejects.toMatchObject({ code: 'canonical_input_mismatch' });
      expect(blocked).not.toHaveBeenCalled();
    }
  });

  it('silent task-position + Bash precondition succeeds on Run 2 after live promotion', async () => {
    const task = createTaskWithOptionalPrecondition({
      name: '静默专属话题巡检',
      schedule: 'every 30m',
      prompt: '静默巡检',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'task',
      scope: 'thread',
      silent: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });

    // Run 1 starts at virtual anchor schedule-task:<id>.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, daemonActiveSessions, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    const virtualKey = sessionKey(`schedule-task:${task.id}`, APP);
    const ds = daemonActiveSessions.get(virtualKey)!;
    expect(ds).toBeTruthy();
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBeUndefined();

    // First botmux send materializes om_silent_real; promotion writes root and rebinds precondition.
    ds.session.rootMessageId = 'om_silent_real';
    await expect(promoteTaskPositionSession(daemonActiveSessions, ds, 'om_silent_real')).resolves.toBe('promoted');
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_silent_real');

    // Run 2 passes precondition and injects into the promoted topic session.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, daemonActiveSessions, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][0]).toBe(ds);
  });

  it('silent task-position + Bash precondition succeeds on Run 2 after restart recovery promotion', async () => {
    const task = createTaskWithOptionalPrecondition({
      name: '重启恢复专属话题',
      schedule: 'every 30m',
      prompt: '静默巡检',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'task',
      scope: 'thread',
      silent: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');

    const persistedSession: Session = {
      sessionId: 'sess-precond-restore',
      chatId: CHAT,
      rootMessageId: `schedule-task:${task.id}`,
      title: 'hidden task',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      scope: 'chat',
      larkAppId: APP,
      deferredScheduleRun: {
        taskId: task.id,
        turnId: `schedule:${task.id}:turn1`,
        routingAnchor: `schedule-task:${task.id}`,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };
    store.set(persistedSession.sessionId, persistedSession);
    writeDeferredTopicBinding(config.session.dataDir, {
      sessionId: persistedSession.sessionId,
      turnId: `schedule:${task.id}:turn1`,
      chatId: CHAT,
      larkAppId: APP,
      routingAnchor: `schedule-task:${task.id}`,
      rootMessageId: 'om_restored_task_root',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await restoreActiveSessions(daemonActiveSessions);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_restored_task_root');

    // Run 2 after restart passes the precondition gate.
    const nextRunExecute = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      nextRunExecute,
    )).resolves.toBe('executed');
    expect(nextRunExecute).toHaveBeenCalledOnce();
  });

  function routedTopic() {
    const session: Session = {
      sessionId: 'session-routed', chatId: CHAT, rootMessageId: ROOT, title: 'topic', status: 'active',
      createdAt: new Date().toISOString(), larkAppId: APP, cliId: 'codex', chatType: 'group',
      creationSource: 'ordinary-feishu', scope: 'thread', lastHumanMessageAt: new Date().toISOString(),
    };
    store.set(session.sessionId, session);
    const existing = {
      session, worker: { killed: false, send: vi.fn() }, workerReady: true, larkAppId: APP, chatId: CHAT,
      chatType: 'group', scope: 'thread', lastScreenStatus: 'idle', workingDir: root, hasHistory: true,
    } as unknown as DaemonSession;
    const select = () => {
      existing.initConfig = { model: 'extra/model', codexModelRoute: { model: 'extra/model', provider: 'primary', port: 9123 } } as any;
    };
    return { active: new Map([[sessionKey(ROOT, APP), existing]]), existing, select };
  }

  it('releases an unsent route change during admission before scheduler recovery', async () => {
    vi.useFakeTimers();
    try {
      const { active, select } = routedTopic();
      const task = realScheduler.addTask({
        id: 'task0001', name: 'check', schedule: 'every 30m', prompt: 'poll', workingDir: root,
        chatId: CHAT, larkAppId: APP, owner: { kind: 'ownerless' }, rootMessageId: ROOT,
        scope: 'thread', executionPosition: 'topic', silent: true,
      });
      const runId = 'run-route';
      const turnId = 'schedule:task0001:route';
      authority.updateTask(APP, task.id, row => ({ ...row, lastRunId: runId, lastStatus: 'running' }));
      const result = await executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, undefined, {
        runId, turnId, onBeforeDispatch: async () => {
          expect(realScheduler.markDeferredTargetDispatching(task.id, runId, CHAT, turnId, APP)).toBe(true);
          select();
        },
      });
      expect(result).toBe('deferred');
      expect(sendWorkerInputMock).not.toHaveBeenCalled();
      expect(forkWorkerMock).not.toHaveBeenCalled();
      authority.close();
      authority = ScheduleAuthorityStore.open(config.session.dataDir);
      realScheduler.setScheduleAuthorityStore(authority);
      realScheduler.startScheduler();
      const parked = realScheduler.getRuntimeTask(task.id, APP)!.deferredRun!;
      expect(parked.targets[CHAT]).toBe('waiting');
      expect(parked.targetTurnIds?.[CHAT]).toBe(turnId);
    } finally {
      realScheduler.stopScheduler();
      vi.useRealTimers();
    }
  });

  it('retains the isolated follow-active landing across two runs with a routed human topic', async () => {
    const { active, existing, select } = routedTopic();
    select();
    const task = createTaskWithOptionalPrecondition({
      name: 'follow', schedule: 'every 30m', prompt: 'check', workingDir: root,
      chatId: CHAT, chatType: 'group', larkAppId: APP, executionPosition: 'topic', scope: 'thread',
      rootMessageId: ROOT, creatorChatId: CHAT, creatorRootMessageId: ROOT, followActive: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    findActiveThreadSessionsByChatMock.mockImplementation(() => [...active.values()].map(ds => ds.session));
    sendMessageMock.mockResolvedValueOnce('om_isolated_1');
    const run = () => executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!, APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    );
    await expect(run()).resolves.toBe('executed');
    await expect(run()).resolves.toBe('executed');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_isolated_1');
    expect(active.get(sessionKey(ROOT, APP))).toBe(existing);
  });

  it('followActive + Bash precondition succeeds across Run 1 topic move and Run 2', async () => {
    const task = createTaskWithOptionalPrecondition({
      name: '跟随活跃话题巡检',
      schedule: 'every 30m',
      prompt: '检查状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: ROOT,
      creatorChatId: CHAT,
      creatorRootMessageId: ROOT,
      followActive: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');

    findActiveThreadSessionsByChatMock.mockImplementation(() => [{
      sessionId: 'sess-human-active',
      chatId: CHAT,
      rootMessageId: 'om_human_topic_2',
      title: 'human',
      scope: 'thread',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastHumanMessageAt: '2026-01-01T09:00:00.000Z',
    }]);
    const active = new Map<string, DaemonSession>();

    // Run 1 moves landing point from ROOT to om_human_topic_2 and rebinds precondition.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_human_topic_2');

    // Run 2 passes precondition and continues in om_human_topic_2.
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    expect(active.get(sessionKey('om_human_topic_2', APP))).toBeTruthy();
  });

  it('new-topic + Bash precondition creates a fresh topic on both Run 1 and Run 2', async () => {
    let seq = 0;
    sendMessageMock.mockImplementation(async () => `om_fresh_${++seq}`);
    const task = createTaskWithOptionalPrecondition({
      name: '每次新话题巡检',
      schedule: 'every 30m',
      prompt: '检查状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'new-topic',
      scope: 'chat',
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    const active = new Map<string, DaemonSession>();

    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');
    await expect(executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    )).resolves.toBe('executed');

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(active.has(sessionKey('om_fresh_1', APP))).toBe(true);
    expect(active.has(sessionKey('om_fresh_2', APP))).toBe(true);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBeUndefined();
  });

  it('task-position seed + transient bind failure reuses the published root on the next fire', async () => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { schedulePreconditionPath } = await import('../src/services/schedule-precondition-store.js');
    const task = createTaskWithOptionalPrecondition({
      name: '首跑重绑瞬时失败',
      schedule: 'every 30m',
      prompt: '检查服务状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'task',
      scope: 'thread',
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    const sidecar = schedulePreconditionPath(APP, task.id);
    const originalSidecar = readFileSync(sidecar, 'utf8');
    let seq = 0;
    sendMessageMock.mockImplementation(async () => {
      const seed = `om_transient_seed_${++seq}`;
      if (seq === 1) writeFileSync(sidecar, '{corrupt', { mode: 0o600 });
      return seed;
    });
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });
    const active = new Map<string, DaemonSession>();
    const run = () => executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    );

    await expect(run()).rejects.toMatchObject({ code: 'corrupt_record' });
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_transient_seed_1');
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)?.transition)
      .toMatchObject({ reason: 'task-materialize', afterRootMessageId: 'om_transient_seed_1' });
    expect(active.size).toBe(0);

    writeFileSync(sidecar, originalSidecar, { mode: 0o600 });
    await expect(run()).resolves.toBe('executed');

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(active.get(sessionKey('om_transient_seed_1', APP))).toBeTruthy();
    expect(active.has(sessionKey('om_transient_seed_2', APP))).toBe(false);
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)).toBeUndefined();
  });

  it('followActive fresh seed keeps awaiting-session until the recovered fire reuses its root', async () => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { schedulePreconditionPath } = await import('../src/services/schedule-precondition-store.js');
    const task = createTaskWithOptionalPrecondition({
      name: '跟随活跃新话题恢复',
      schedule: 'every 30m',
      prompt: '检查状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: ROOT,
      creatorChatId: CHAT,
      creatorRootMessageId: ROOT,
      followActive: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    findActiveThreadSessionsByChatMock.mockImplementation(() => []);
    const sidecar = schedulePreconditionPath(APP, task.id);
    const originalSidecar = readFileSync(sidecar, 'utf8');
    let seq = 0;
    sendMessageMock.mockImplementation(async () => {
      const seed = `om_follow_fresh_${++seq}`;
      if (seq === 1) writeFileSync(sidecar, '{corrupt', { mode: 0o600 });
      return seed;
    });
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });
    const active = new Map<string, DaemonSession>();
    const run = () => executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(realScheduler.getRuntimeTask(task.id, APP)!, active, refreshCliVersion, extra),
    );

    await expect(run()).rejects.toMatchObject({ code: 'corrupt_record' });
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_follow_fresh_1');
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)?.transition)
      .toMatchObject({ state: 'pending', awaitSession: true, afterRootMessageId: 'om_follow_fresh_1' });
    expect(active.size).toBe(0);

    writeFileSync(sidecar, originalSidecar, { mode: 0o600 });
    await expect(run()).resolves.toBe('executed');

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_follow_fresh_1');
    expect(active.get(sessionKey('om_follow_fresh_1', APP))).toBeTruthy();
    expect(active.has(sessionKey('om_follow_fresh_2', APP))).toBe(false);
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)).toBeUndefined();
  });

  it('followActive awaiting-session rejects edits while admission is blocked and still reuses seed1', async () => {
    const task = createTaskWithOptionalPrecondition({
      name: '等待投递时编辑',
      schedule: 'every 30m',
      prompt: '检查状态',
      workingDir: root,
      chatId: CHAT,
      chatType: 'group',
      larkAppId: APP,
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: ROOT,
      creatorChatId: CHAT,
      creatorRootMessageId: ROOT,
      followActive: true,
      owner: { kind: 'ownerless' },
    }, APP, 'printf 1');
    findActiveThreadSessionsByChatMock.mockImplementation(() => []);
    let seq = 0;
    sendMessageMock.mockImplementation(async () => `om_awaiting_edit_${++seq}`);
    forkWorkerMock.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false, send: vi.fn() } as any;
    });
    forkWorkerMock.mockClear();
    const active = new Map<string, DaemonSession>();
    const run = (onBeforeDispatch?: () => Promise<boolean>) => executeScheduledTaskWithPrecondition(
      realScheduler.getRuntimeTask(task.id, APP)!,
      APP,
      extra => executeScheduledTask(
        realScheduler.getRuntimeTask(task.id, APP)!,
        active,
        refreshCliVersion,
        extra,
        { onBeforeDispatch },
      ),
    );

    let admissionStarted!: () => void;
    const started = new Promise<void>(resolve => { admissionStarted = resolve; });
    let releaseAdmission!: (accepted: boolean) => void;
    const admission = new Promise<boolean>(resolve => { releaseAdmission = resolve; });
    const firstRun = run(() => {
      admissionStarted();
      return admission;
    });
    await started;
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)?.transition)
      .toMatchObject({ state: 'awaiting-session', afterRootMessageId: 'om_awaiting_edit_1' });

    expect(updateTaskWithOptionalPrecondition(task.id, { name: '改名仍太早' }, APP))
      .toMatchObject({ ok: false, error: 'schedule_runtime_root_session_pending' });
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)?.transition)
      .toMatchObject({ state: 'awaiting-session', afterRootMessageId: 'om_awaiting_edit_1' });

    releaseAdmission(false);
    await expect(firstRun).resolves.toBe('deferred');
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(active.size).toBe(0);
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)?.transition)
      .toMatchObject({ state: 'awaiting-session', afterRootMessageId: 'om_awaiting_edit_1' });

    await expect(run()).resolves.toBe('executed');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(realScheduler.getRuntimeTask(task.id, APP)?.rootMessageId).toBe('om_awaiting_edit_1');
    expect(active.get(sessionKey('om_awaiting_edit_1', APP))).toBeTruthy();
    expect(active.has(sessionKey('om_awaiting_edit_2', APP))).toBe(false);
    expect(authority.getPendingRuntimeRootTransition(APP, task.id)).toBeUndefined();
  });
});

it.each(['topic', 'top-level', 'race', 'unpin', 'other-task', 'excluded-fire'])(
  'isolates routed Codex sessions from scheduled work (%s)', async mode => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const prior = BOT.config;
    const model = 'extra/model';
    const gateway = { model, provider: 'primary', port: 9123 };
    BOT.config = {
      ...prior, cliId: 'codex', codexRpcInput: false, customModelsOnly: true, customModels: ['base/a'],
      codexModelRoute: {
        ...gateway, defaultChats: [], defaultTasks: ['weekly'], excludeChats: [], excludeKeywords: ['oncall'],
      },
    } as typeof prior;
    try {
      const active = new Map();
      const scope = mode === 'topic' || mode === 'excluded-fire' ? 'thread' : 'chat';
      const anchor = scope === 'thread' ? ROOT : CHAT;
      const session: any = {
        sessionId: 'sess-test', chatId: CHAT, rootMessageId: ROOT, title: 'Example', status: 'active',
        createdAt: new Date().toISOString(), scope, chatType: 'group', larkAppId: APP,
        cliId: 'codex', creationSource: 'ordinary-feishu',
      };
      const pin = () => {
        session.modelPin = { model, source: 'card', setBy: 'ou_owner', setAt: new Date().toISOString() };
      };
      if (mode === 'race') {
        getChatModeMock.mockImplementationOnce(async () => {
          vi.advanceTimersByTime(20);
          pin();
          return 'group';
        });
      } else if (mode === 'other-task' || mode === 'excluded-fire') {
        session.creationSource = 'schedule';
        session.codexRouteTaskId = 'weekly';
      } else if (mode !== 'unpin') {
        pin();
      }
      store.set(session.sessionId, session);
      const existing = {
        session, worker: { killed: false, send: vi.fn() }, workerPort: 1234, workerToken: 'tok',
        larkAppId: APP, chatId: CHAT, chatType: 'group', scope, spawnedAt: 0, cliVersion: 'test-cli-v1',
        lastMessageAt: 0, hasHistory: true, workingDir: '/tmp', lastScreenStatus: 'idle',
        initConfig: mode === 'unpin' || mode === 'excluded-fire' ? { model, codexModelRoute: gateway } : undefined,
      };
      active.set(sessionKey(anchor, APP), existing);
      const result = await executeScheduledTask(baseTask({
        id: mode === 'excluded-fire' ? 'weekly' : 'task0001',
        executionPosition: scope === 'thread' ? 'topic' : 'top-level',
        scope, rootMessageId: scope === 'thread' ? ROOT : undefined, silent: true,
      }), active, refreshCliVersion, mode === 'excluded-fire' ? 'new oncall incident' : undefined);
      expect(sendWorkerInputMock.mock.calls.some(c => c[0] === existing)).toBe(false);
      expect(active.get(sessionKey(anchor, APP))).toBe(existing);
      if (mode === 'race') {
        expect(result).toBe('deferred');
      } else {
        expect(result).toBe('dispatched');
        expect(forkWorkerMock).toHaveBeenCalledTimes(1);
        expect(forkWorkerMock.mock.calls[0][0]).not.toBe(existing);
      }
    } finally {
      BOT.config = prior;
      vi.useRealTimers();
    }
  },
);
