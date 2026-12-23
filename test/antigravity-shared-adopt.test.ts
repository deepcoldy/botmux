import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import type { CommandHandlerDeps } from '../src/core/command-handler.js';
import type { DaemonSession } from '../src/core/types.js';
import type { LarkMessage, Session } from '../src/types.js';
import type { AntigravitySharedConversationSummary } from '../src/services/antigravity-shared-server.js';
import type { WorkerForkAdmission } from '../src/core/worker-pool.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';

const harness = {
  dataDir: '',
  botConfig: undefined as BotConfig | undefined,
  forkWorker: vi.fn(),
};

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { get dataDir() { return harness.dataDir; } },
    daemon: { backendType: 'pty', cliId: 'antigravity', workingDir: '~', workingDirs: ['~'] },
  },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => {
    if (!harness.botConfig) throw new Error('test bot is not configured');
    return {
      config: harness.botConfig,
      botName: 'Antigravity shared test',
      botOpenId: 'ou_bot',
      resolvedAllowedUsers: [],
      resolvedBlockedUsers: [],
    };
  }),
  getAllBots: vi.fn(() => []),
  getBotOpenId: vi.fn(),
  getOwnerOpenId: vi.fn(),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => 'feishu'),
  findOncallChat: vi.fn(),
  effectiveDefaultWorkingDir: vi.fn(),
  effectiveBotDisplayName: vi.fn(),
  loadBotConfigs: vi.fn(() => []),
}));
// No worker-pool module mock: only the narrow deps.forkWorkerForSharedAdopt
// injection is controlled; the real command/router/store remain in use.
// Reply assertions use semantic keys, not user-visible wording.
vi.mock('../src/i18n/index.js', () => {
  let locale: 'zh' | 'en' = 'zh';
  const isLocale = (value: unknown): value is 'zh' | 'en' => value === 'zh' || value === 'en';
  return {
    SUPPORTED_LOCALES: ['zh', 'en'],
    isLocale,
    getDefaultLocale: () => locale,
    setDefaultLocale: (value: 'zh' | 'en') => { locale = value; },
    botLocale: (bot?: { lang?: string }) => isLocale(bot?.lang) ? bot!.lang as 'zh' | 'en' : locale,
    localeForBot: () => locale,
    setBotLookup: () => {},
    setPromptOverrideResolver: () => {},
    promptOverride: () => undefined,
    runWithPromptPreview: <T,>(_context: unknown, fn: () => T) => fn(),
    // Reply assertions use semantic keys, not user-visible wording.
    t: (key: string, params?: Record<string, string | number>) => JSON.stringify({ key, params: params ?? {} }),
    shippedText: (key: string) => key,
  };
});

import {
  antigravitySharedBindingForSession,
  handleCommand,
  startAntigravitySharedConversationSession,
} from '../src/core/command-handler.js';
import { setDefaultLocale } from '../src/i18n/index.js';
import { __testOnly_resetBotTurnMutationGates, withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { activeSessionKey } from '../src/core/types.js';
import {
  AgyCliServerClient,
  type AntigravitySharedConversationSummary as Conversation,
} from '../src/services/antigravity-shared-server.js';
import * as sessionStore from '../src/services/session-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const forkWorker = harness.forkWorker;

const APP_ID = 'cli_agy_shared_adopt_test';
const CHAT_ID = 'oc_agy_shared_adopt';
const ROOT_ID = 'om_agy_shared_adopt';
const CONVERSATION_ID = 'de944915-f46a-444e-a8e1-70afdd4fb7c4';
const conversation: AntigravitySharedConversationSummary = {
  conversationId: CONVERSATION_ID,
  title: 'Shared target',
};

let home: string;
let sourceBinding: ReturnType<typeof antigravitySharedBindingForSession>;

beforeEach(() => {
  harness.dataDir = mkdtempSync(join(tmpdir(), 'botmux-agy-adopt-command-'));
  home = join(harness.dataDir, 'home');
  harness.botConfig = {
    larkAppId: APP_ID,
    larkAppSecret: 'test-secret',
    cliId: 'antigravity',
    backendType: 'pty',
    existingAppServer: { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE },
    env: { HOME: home },
    allowedUsers: [],
    locale: 'zh',
  } as BotConfig;
  harness.forkWorker.mockReset();
  sessionStore.init(APP_ID);
});

afterEach(() => {
  sessionStore.__testOnly_setBeforeRowPersist(undefined);
  __testOnly_resetBotTurnMutationGates();
  vi.restoreAllMocks();
  rmSync(harness.dataDir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture() {
  const session = sessionStore.createSession(CHAT_ID, ROOT_ID, 'Original topic', 'group', 'thread');
  session.larkAppId = APP_ID;
  session.backendType = 'pty';
  session.workingDir = harness.dataDir;
  // An ordinary, unstarted shell may have old launch metadata but no cliId.
  session.wrapperCli = 'old-wrapper';
  session.agentFrozen = true;
  session.lastHumanMessageAt = '2026-12-21T00:00:00.000Z';
  sessionStore.updateSession(session);

  const ds = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    workingDir: harness.dataDir,
    spawnedAt: Date.now(),
    cliVersion: '1.6.1',
    lastMessageAt: Date.now(),
    hasHistory: false,
  } as DaemonSession;
  const activeSessions = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
  const replies: Array<{ key: string; params: Record<string, unknown> }> = [];
  const rawReplies: string[] = [];
  const deps: CommandHandlerDeps = {
    activeSessions,
    forkWorkerForSharedAdopt: harness.forkWorker,
    sessionReply: vi.fn(async (_rootId, content) => {
      rawReplies.push(content);
      try {
        replies.push(JSON.parse(content));
      } catch {
        // Plain-text refusal replies (e.g. sessionMutationBlockedMessage) are not JSON-wrapped i18n keys.
      }
      return 'om_test_reply';
    }),
    getActiveCount: () => activeSessions.size,
    lastRepoScan: new Map(),
  };
  sourceBinding = antigravitySharedBindingForSession(ds, harness.botConfig!);
  return {
    ds,
    deps,
    replies,
    rawReplies,
    before: structuredClone(session),
    replyKeys: () => replies.map(reply => reply.key),
  };
}

function expectOriginalRestored(input: ReturnType<typeof fixture>) {
  const { ds, before } = input;
  expect(ds.session).toEqual(before);
  expect(sessionStore.getSessionFresh(ds.session.sessionId)).toEqual(before);
  expect(ds.workingDir).toBe(before.workingDir);
  expect(ds.hasHistory).toBe(false);
  expect(ds.adoptedFrom).toBeUndefined();
}

function deferFork() {
  let admission: ((value: WorkerForkAdmission) => void) | undefined;
  vi.mocked(forkWorker).mockImplementation((_ds, _input, _resume, opts) => {
    admission = opts?.onAdmission;
    admission?.('deferred');
    return true;
  });
  return (value: WorkerForkAdmission) => {
    if (!admission) throw new Error('fork admission callback was not registered');
    admission(value);
  };
}

/** Simulate a committed write from another owner between rollback admission and
 * the store's semantic CAS. The real database and production hook remain in use. */
function mutateDurableRow(sessionId: string, mutate: (row: Session) => void) {
  const path = join(sessionStore.sessionStoreSqliteDir(APP_ID, harness.dataDir), 'sessions.db');
  const db = openDatabaseSyncOrThrow(path);
  try {
    const hit = db.prepare('SELECT row FROM sessions WHERE session_id=?').get(sessionId) as { row: string } | undefined;
    if (!hit) throw new Error('test row disappeared');
    const row = JSON.parse(hit.row) as Session;
    mutate(row);
    const result = db.prepare('UPDATE sessions SET row=? WHERE session_id=?').run(JSON.stringify(row), sessionId);
    expect(Number(result.changes)).toBe(1);
  } finally {
    db.close();
  }
}

describe('Antigravity shared /adopt durable admission', () => {
  it('restores the complete original row and reports start_failed when fork throws after the first commit', async () => {
    const input = fixture();
    vi.mocked(forkWorker).mockImplementation(() => { throw new Error('controlled fork throw'); });

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    expect(forkWorker).toHaveBeenCalledOnce();
    expect(input.replyKeys()).toEqual(['cmd.antigravity_shared_adopt.start_failed']);
    expect(input.replies[0]?.params.error).toBe('Error: controlled fork throw');
    expectOriginalRestored(input);
  });

  it('treats a false fork result as rejection, rolls back, and never reports success', async () => {
    const input = fixture();
    vi.mocked(forkWorker).mockReturnValue(false);

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    expect(input.replyKeys()).toEqual(['cmd.antigravity_shared_adopt.start_failed']);
    expectOriginalRestored(input);
  });

  it.each(['rejected', 'accepted'] as const)('settles deferred admission through %s', async terminal => {
    const input = fixture();
    const settle = deferFork();

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    expect(input.replyKeys()).toEqual(['cmd.antigravity_shared_adopt.start_pending']);
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)).toMatchObject({
      cliId: 'antigravity', cliSessionId: CONVERSATION_ID, sharedServer: sourceBinding,
    });

    settle(terminal);
    if (terminal === 'accepted') {
      expect(input.replyKeys()).toEqual([
        'cmd.antigravity_shared_adopt.start_pending',
        'cmd.antigravity_shared_adopt.success',
      ]);
      expect(input.ds.session.sharedServer).toEqual(sourceBinding);
      expect(sessionStore.getSessionFresh(input.ds.session.sessionId)?.sharedServer).toEqual(sourceBinding);
    } else {
      expect(input.replyKeys()).toEqual([
        'cmd.antigravity_shared_adopt.start_pending',
        'cmd.antigravity_shared_adopt.start_failed',
      ]);
      expectOriginalRestored(input);
    }
  });

  it('preserves a competing durable binding when rollback semantic CAS fails and reports rollback_failed', async () => {
    const input = fixture();
    const settle = deferFork();
    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    const newerHumanAt = '2026-12-21T00:01:00.000Z';
    sessionStore.__testOnly_setBeforeRowPersist(sessionId => {
      if (sessionId !== input.ds.session.sessionId) return;
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      mutateDurableRow(sessionId, row => {
        row.cliSessionId = '11111111-1111-1111-1111-111111111111';
        row.lastHumanMessageAt = newerHumanAt;
      });
    });
    settle('rejected');

    expect(input.replyKeys()).toEqual([
      'cmd.antigravity_shared_adopt.start_pending',
      'cmd.antigravity_shared_adopt.rollback_failed',
    ]);
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)).toMatchObject({
      cliSessionId: '11111111-1111-1111-1111-111111111111',
      sharedServer: sourceBinding,
      lastHumanMessageAt: newerHumanAt,
    });
    expect(input.ds.session.cliSessionId).toBe('11111111-1111-1111-1111-111111111111');
    expect(input.ds.session.lastHumanMessageAt).toBe(newerHumanAt);
  });

  it('does not roll back over a newer lastHumanMessageAt and reports rollback_failed', async () => {
    const input = fixture();
    const settle = deferFork();
    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    const newerHumanAt = '2026-12-21T00:02:00.000Z';
    input.ds.session.lastHumanMessageAt = newerHumanAt;
    sessionStore.updateSession(input.ds.session);
    settle('rejected');

    expect(input.replyKeys()).toEqual([
      'cmd.antigravity_shared_adopt.start_pending',
      'cmd.antigravity_shared_adopt.rollback_failed',
    ]);
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)).toMatchObject({
      cliSessionId: CONVERSATION_ID,
      sharedServer: sourceBinding,
      lastHumanMessageAt: newerHumanAt,
    });
    expect(input.ds.session.lastHumanMessageAt).toBe(newerHumanAt);
  });

  it('does not roll back a newer settled turn from the same timestamp millisecond', async () => {
    const input = fixture();
    const settle = deferFork();
    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    const newerTurn = {
      turnId: 'om_same_millisecond_new_turn', outcome: 'delivered' as const,
      at: Date.parse(input.before.lastHumanMessageAt!),
    };
    // Deliberately keep lastHumanMessageAt unchanged: durable turn identity,
    // not timestamp uniqueness, must veto this late rejection.
    input.ds.session.lastTurn = newerTurn;
    sessionStore.updateSession(input.ds.session);
    settle('rejected');

    expect(input.replyKeys()).toEqual([
      'cmd.antigravity_shared_adopt.start_pending',
      'cmd.antigravity_shared_adopt.rollback_failed',
    ]);
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)).toMatchObject({
      cliSessionId: CONVERSATION_ID,
      sharedServer: sourceBinding,
      lastTurn: newerTurn,
      lastHumanMessageAt: input.before.lastHumanMessageAt,
    });
  });

  it('rejects commit when the effective source changes while conversation lookup is awaiting', async () => {
    const input = fixture();
    const lookup = deferred<Conversation[]>();
    const entered = deferred<void>();
    vi.spyOn(AgyCliServerClient.prototype, 'listConversations').mockImplementation(async () => {
      entered.resolve();
      return lookup.promise;
    });
    const message: LarkMessage = {
      messageId: 'om_adopt_message', rootId: ROOT_ID, chatId: CHAT_ID, chatType: 'group',
      senderId: 'ou_owner', senderType: 'user', msgType: 'text',
      content: `/adopt ${CONVERSATION_ID}`, createTime: String(Date.now()),
    };

    const command = handleCommand('/adopt', ROOT_ID, message, input.deps, APP_ID);
    await entered.promise;
    harness.botConfig = {
      ...harness.botConfig!,
      env: { HOME: join(harness.dataDir, 'changed-home') },
    };
    lookup.resolve([conversation]);
    await command;

    expect(forkWorker).not.toHaveBeenCalled();
    expect(input.replyKeys()).toEqual(['cmd.antigravity_shared_adopt.source_changed']);
    expectOriginalRestored(input);
  });

  it.each([
    {
      label: 'principal_lane_tail',
      seed: (session: Session) => {
        session.principalLaneQueuedTurns = [{
          version: 1,
          turnId: 'om_lane_1',
          caller: { requestUserOpenId: 'ou_owner', senderType: 'user' },
          userPrompt: 'queued',
          title: 'queued',
          cliInput: { content: 'queued' },
          createdAt: '2026-12-21T00:00:00.000Z',
          resume: true,
          dispatchState: 'queued',
        }];
        sessionStore.updateSession(session);
      },
      expectedReason: '排队中的消息',
      verifySeeded: (fresh: Session) => {
        expect(fresh.principalLaneQueuedTurns).toHaveLength(1);
      },
    },
    {
      label: 'queued_todo',
      seed: (session: Session) => {
        session.queued = true;
        sessionStore.updateSession(session);
      },
      expectedReason: '排队中的待办消息',
      verifySeeded: (fresh: Session) => {
        expect(fresh.queued).toBe(true);
      },
    },
    {
      label: 'repository_setup',
      seed: (session: Session) => {
        session.pendingRepoSetup = { mode: 'picker', prompt: 'pick repo', turnId: 'om_pick_1' } as Session['pendingRepoSetup'];
        sessionStore.updateSession(session);
      },
      expectedReason: '仓库选择',
      verifySeeded: (fresh: Session) => {
        expect(fresh.pendingRepoSetup?.mode).toBe('picker');
      },
    },
    {
      label: 'antigravity_creating',
      seed: (session: Session) => {
        const opening = {
          serverFile: sourceBinding.serverFile,
          home: sourceBinding.home,
          phase: 'creating' as const,
        };
        sessionStore.mutateOwnedSessionsAtomically([session.sessionId], fresh => {
          const row = fresh.get(session.sessionId)!;
          row.antigravitySharedOpening = opening;
        }, { sharedThreadOpeningWrite: true });
        session.antigravitySharedOpening = opening;
      },
      expectedReason: 'Antigravity 共享对话创建记录',
      verifySeeded: (fresh: Session) => {
        expect(fresh.antigravitySharedOpening?.phase).toBe('creating');
      },
    },
  ])('reports owner-specific refusal wording without mutating the durable row when blocked by $label', async ({ seed, expectedReason, verifySeeded }) => {
    const input = fixture();
    seed(input.ds.session);
    const seededFresh = sessionStore.getSessionFresh(input.ds.session.sessionId)!;
    verifySeeded(seededFresh);
    const snapshot = structuredClone(input.ds.session);

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);

    expect(forkWorker).not.toHaveBeenCalled();
    expect(input.rawReplies).toHaveLength(1);
    expect(input.rawReplies[0]).toContain(expectedReason);
    expect(input.rawReplies[0]).toContain('不能切换 Antigravity 共享对话');
    expect(input.rawReplies[0]).not.toContain('Codex App');
    expect(input.ds.session).toEqual(snapshot);
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)).toEqual(snapshot);
  });

  it('preserves English locale for owner-specific shared-adopt refusals', async () => {
    setDefaultLocale('en');
    try {
      const queuedInput = fixture();
      queuedInput.ds.session.principalLaneQueuedTurns = [{
        version: 1,
        turnId: 'om_lane_en',
        caller: { requestUserOpenId: 'ou_owner', senderType: 'user' },
        userPrompt: 'queued',
        title: 'queued',
        cliInput: { content: 'queued' },
        createdAt: '2026-12-21T00:00:00.000Z',
        resume: true,
        dispatchState: 'queued',
      }];
      sessionStore.updateSession(queuedInput.ds.session);

      await startAntigravitySharedConversationSession(conversation, queuedInput.ds, queuedInput.deps, APP_ID, sourceBinding);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(queuedInput.rawReplies).toHaveLength(1);
      expect(queuedInput.rawReplies[0]).toContain('queued messages');
      expect(queuedInput.rawReplies[0]).toContain('cannot switch to an Antigravity shared conversation yet');
      expect(queuedInput.rawReplies[0]).not.toMatch(/[\u4e00-\u9fff]/);

      const creatingInput = fixture();
      const opening = {
        serverFile: sourceBinding.serverFile,
        home: sourceBinding.home,
        phase: 'creating' as const,
      };
      sessionStore.mutateOwnedSessionsAtomically([creatingInput.ds.session.sessionId], fresh => {
        fresh.get(creatingInput.ds.session.sessionId)!.antigravitySharedOpening = opening;
      }, { sharedThreadOpeningWrite: true });
      creatingInput.ds.session.antigravitySharedOpening = opening;

      await startAntigravitySharedConversationSession(conversation, creatingInput.ds, creatingInput.deps, APP_ID, sourceBinding);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(creatingInput.rawReplies).toHaveLength(1);
      expect(creatingInput.rawReplies[0]).toContain('unreconciled Antigravity shared conversation creation record');
      expect(creatingInput.rawReplies[0]).toContain('cannot switch to an Antigravity shared conversation yet');
      expect(creatingInput.rawReplies[0]).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      setDefaultLocale('zh');
    }
  });

  it('reports the post-gate blocking owner when losing the mutation gate race', async () => {
    const input = fixture();
    const gateHeld = deferred<void>();
    const entered = deferred<void>();
    const holder = withBotTurnMutation(APP_ID, async () => {
      entered.resolve();
      await gateHeld.promise;
      input.ds.session.queued = true;
      sessionStore.updateSession(input.ds.session);
    });
    await entered.promise;

    const pending = startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, sourceBinding);
    await Promise.resolve();
    gateHeld.resolve();
    await Promise.all([holder, pending]);

    expect(forkWorker).not.toHaveBeenCalled();
    expect(input.rawReplies).toHaveLength(1);
    expect(input.rawReplies[0]).toContain('排队中的待办消息');
    expect(input.rawReplies[0]).toContain('不能切换 Antigravity 共享对话');
    expect(input.rawReplies[0]).not.toContain('Codex App');
    expect(input.ds.session.sharedServer).toBeUndefined();
    expect(sessionStore.getSessionFresh(input.ds.session.sessionId)?.sharedServer).toBeUndefined();
  });
});
