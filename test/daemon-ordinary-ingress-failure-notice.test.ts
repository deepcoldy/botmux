import {
  __testOnly_durablePrimaryWorkerAdmission,
  __testOnly_handleDocComment,
  __testOnly_recordDurablePrimaryInputCommit,
} from '../src/daemon.js';
import { putDocSubscription, type DocSubscription } from '../src/services/doc-subs-store.js';
/**
 * 普通消息处理链终态失败的可行动提示（ingress failure notice）。
 *
 * transport 已 ACK（用户看到消息发出去了）之后，异常把 handleThreadReply /
 * handleNewTopic 整条投递链掀翻时，此前只剩 event-dispatcher 的 log-only
 * catch——用户视角就是机器人吞消息。本文件驱动真实路由入口断言：
 *   - 投递链异常 → 话题里收到一条可行动提示，且原错误原样重抛（dispatcher
 *     既有日志语义不变）；
 *   - 提示本身发送失败 → 只降级为 warn，原错误仍然重抛，不被通知错误顶掉；
 *   - 正常投递 → 不发提示（无误报）。
 *
 * 提示文案按接纳阶段区分（PR #846 review）：本轮 inbound 已被真正接纳后
 *（durable tail、pendingRepo staging、live worker 收下、fork 成功——注意
 * messageQueue append 不算接纳，queues/*.jsonl 仅供 dashboard 预览），失败
 * 只可能出在接纳之后的状态回复支路——此时绝不能提示「请重发」（重发会让同一
 * 任务再次入队、CLI 重复执行），改回「已接收勿重发」的澄清，且失败处理本身
 * 不得产生第二个队列项。反向约束同样被钉住：refork 抛错、/vc-auth 纯拒绝等
 * 未接纳失败必须保持「请重发」。
 *
 * Run:  pnpm vitest run test/daemon-ordinary-ingress-failure-notice.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-ingress-notice-${crypto.randomUUID()}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    getMessageDetail: vi.fn(),
    addReaction: vi.fn(async () => 'reaction_received'),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveTargetAppOpenId: vi.fn(async (_appId: string, unionId: string) => ({
      status: 'resolved' as const,
      openId: `ou_target_${unionId.slice(3)}`,
    })),
    resolveSender: vi.fn(async (_appId: string, openId: string | undefined, senderType: string | undefined) => (
      openId
        ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const }
        : undefined
    )),
    sessions,
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => {
      const session = {
        sessionId: `sess-fake-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType,
      };
      sessions.set(session.sessionId, session);
      return session;
    }),
    createSessionWithOwnedMutation: vi.fn((input: any, mutate: (fresh: Map<string, any>, draft: any) => unknown) => {
      const draft = {
        sessionId: `sess-fake-${++seq}`,
        chatId: input.chatId,
        rootMessageId: input.rootMessageId,
        title: input.title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType: input.chatType,
      };
      const rows = new Map(input.ownedSessionIds.map((id: string) => [id, structuredClone(sessions.get(id))]));
      const result = mutate(rows, draft);
      for (const [id, session] of rows) sessions.set(id, session);
      sessions.set(draft.sessionId, draft);
      return { session: draft, result, rows };
    }),
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    updateSessionPid: vi.fn(),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessionsStrict: vi.fn(() => [...sessions.values()]),
    mutateOwnedSessionsAtomically: vi.fn((ids: string[], mutate: (fresh: Map<string, any>) => unknown) => {
      const fresh = new Map(ids.map(id => [id, structuredClone(sessions.get(id))]));
      const result = mutate(fresh);
      for (const [id, session] of fresh) sessions.set(id, session);
      return { result, rows: fresh };
    }),
    closeSession: vi.fn((sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'closed';
    }),
    forkWorker: vi.fn((ds: any) => {
      ds.worker = { killed: false, send: vi.fn() };
    }),
    forkAdoptWorker: vi.fn(),
    sendWorkerInput: vi.fn(() => true),
    updateCodexCliEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
    scanMultipleProjects: vi.fn(() => [] as any[]),
    getAvailableBots: vi.fn(async () => [] as any[]),
    downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    getMessageDetail: mocks.getMessageDetail,
    addReaction: mocks.addReaction,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
    resolveTargetAppOpenId: mocks.resolveTargetAppOpenId,
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    createSession: mocks.createSession,
    createSessionWithOwnedMutation: mocks.createSessionWithOwnedMutation,
    updateSession: mocks.updateSession,
    updateSessionPid: mocks.updateSessionPid,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessionsStrict: mocks.listSessionsStrict,
    mutateOwnedSessionsAtomically: mocks.mutateOwnedSessionsAtomically,
    closeSession: mocks.closeSession,
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return { ...actual, forkWorker: mocks.forkWorker,
    forkAdoptWorker: mocks.forkAdoptWorker,
    sendWorkerInput: (...args: any[]) => String(args[2] ?? '').startsWith('om_effort')
      ? mocks.sendWorkerInput(...args) : actual.sendWorkerInput(...args),
    updateCodexCliEffort: mocks.updateCodexCliEffort };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: mocks.getAvailableBots,
    downloadResources: mocks.downloadResources,
  };
});

vi.mock('../src/services/project-scanner.js', async () => {
  const actual = await vi.importActual<any>('../src/services/project-scanner.js');
  return { ...actual, scanMultipleProjects: mocks.scanMultipleProjects };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

// The「下一步」row's card writes, recorded instead of sent. Only the re-fork
// cases below put a row on a card; any other turn start finds none to move.
const nextStepWrites = vi.hoisted(() => [] as string[]);
vi.mock('../src/core/next-step-io.js', () => {
  const card = JSON.stringify({ schema: '2.0', body: { elements: [
    { tag: 'markdown', content: 'answer' },
    { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'signature' },
  ] } });
  return { nextStepIo: {
    enabled: () => true,
    locale: () => 'zh',
    issue: (_ds: unknown, prompt: string) => ({ payload: prompt, sig: 'sig' }),
    readCard: async () => card,
    cardId: async (_ds: unknown, messageId: string) => `card_${messageId}`,
    insert: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`insert ${messageId}`); },
    replace: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`replace ${messageId}`); },
    remove: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`remove ${messageId}`); },
    now: () => Date.now(),
    warn: () => {},
  } };
});

import { mkdirSync, readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';

import { getBot, registerBot } from '../src/bot-registry.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { truncateUtf8Bytes } from '../src/im/lark/session-model-picker.js';
import { sessionKey } from '../src/core/types.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_completedTurnHasCrossPrincipalFollower as completedTurnHasCrossPrincipalFollower,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_driveCrossPrincipalInterruptions as driveCrossPrincipalInterruptions,
  __testOnly_driveNextXpiSharedCwdTurn as driveNextXpiSharedCwdTurn,
  __testOnly_forkReservedInitialSession as forkReservedInitialSession,
  __testOnly_notifyCrossPrincipalTerminal as notifyCrossPrincipalTerminal,
  __testOnly_notifyOrdinaryIngressFailure as notifyOrdinaryIngressFailure,
  __testOnly_resolveXpiHumanOpenId as resolveXpiHumanOpenId,
  __testOnly_restoreSessionsAndScheduleStartupRecovery as restoreSessionsAndScheduleStartupRecovery,
} from '../src/daemon.js';
import {
  getActiveSessionsRegistry,
  setActiveSessionsRegistry,
  stampIdleSinceAt,
  initWorkerPool,
  __testOnly_resetOrdinaryImDeliveries,
  __testOnly_setupWorkerHandlers,
  __testOnly_setSuspendBackingVerifier,
  suspendWorker,
  hasCurrentDurableRawInputDispatch,
  hasCurrentDurableRawInputPreparation,
} from '../src/core/worker-pool.js';
import {
  applyIdleAutoCompactSetting,
  runIdleAutoCompactSweep,
  type IdleAutoCompactSweepDeps,
} from '../src/core/idle-auto-compact.js';
import { noteReforkTurnStarted } from '../src/core/refork-turn-start.js';
import { XpiSharedCwdQueueFullError } from '../src/core/xpi-shared-cwd-admission.js';
import { MissingWorkingDirError } from '../src/core/working-dir-recovery.js';
import { markTransientWorkerSpawnError } from '../src/core/worker-spawn-retry.js';
import { ExistingAppServerAdoptRequiredError } from '../src/core/existing-app-server.js';
import {
  findPendingAskByAnchor,
  setCardDispatcher,
  setCanTalkChecker,
  tryResolveAsk,
} from '../src/core/ask-broker.js';
import { createLarkAskCardDispatcher } from '../src/im/lark/ask-card.js';
import { t as tr, localeForBot } from '../src/i18n/index.js';
import type { DaemonSession } from '../src/core/types.js';
import { messageAckRegistry } from '../src/core/steward/message-ack.js';
import {
  nextStepIdle,
  noteNextStepCard,
  noteNextStepSuggestion,
  noteNextStepTurnStarted,
} from '../src/core/next-step-suggestion.js';
import { nextStepIo } from '../src/core/next-step-io.js';

const APP = 'ingress_notice_app';
const CHAT = 'oc_ingress_notice_chat';
const OWNER = 'ou_owner';
const XPI_BOT_OPEN_ID = 'ou_xpi_receiving_bot';
const NOW = new Date().toISOString();

function makeEventData(messageId: string, text: string, rootId?: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      root_id: rootId,
      chat_id: CHAT,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function makeInlinePostEventData(messageId: string, text: string, rootId: string, mentionId: string): any {
  const event = makeEventData(messageId, '', rootId);
  event.message.message_type = 'post';
  event.message.content = JSON.stringify({ zh_cn: { title: '', content: [[
    { tag: 'at', user_id: mentionId, user_name: 'ReceiptBot' },
    { tag: 'text', text: ` ${text}` },
  ]] } });
  return event;
}

function makeBotEventData(messageId: string, text: string, rootId: string): any {
  return {
    sender: {
      sender_id: { open_id: 'ou_proposer_bot', union_id: 'on_proposer_bot' },
      sender_type: 'app',
    },
    message: {
      message_id: messageId,
      root_id: rootId,
      chat_id: CHAT,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function makeCtx(anchor: string, messageId: string): any {
  return {
    chatId: CHAT,
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor,
    larkAppId: APP,
  };
}

function makeFakeIpcWorker(pid = 12345): any {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.connected = true;
  worker.pid = pid;
  worker.send = vi.fn(() => true);
  worker.kill = vi.fn();
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function rawWrites(worker: any, content?: string): any[] {
  return worker.send.mock.calls
    .map((call: any[]) => call[0])
    .filter((message: any) => message?.type === 'raw_input' && (content === undefined || message.content === content));
}

function seedThreadSession(anchor: string, title: string): DaemonSession {
  const ds = {
    scope: 'thread',
    chatId: CHAT,
    chatType: 'group',
    larkAppId: APP,
    worker: null,
    workerPort: null,
    workerToken: null,
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    ownerOpenId: OWNER,
    session: {
      sessionId: 'sess-seeded-' + Math.random().toString(36).slice(2),
      chatId: CHAT,
      rootMessageId: anchor,
      title,
      status: 'active',
      createdAt: NOW,
      larkAppId: APP,
    },
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(anchor, APP), ds);
  return ds;
}

/** The previous turn ended with a「下一步」row on its card. */
async function seedNextStepRow(ds: DaemonSession, turnId: string, messageId: string): Promise<void> {
  nextStepWrites.length = 0;
  noteNextStepTurnStarted(ds, turnId, nextStepIo);
  noteNextStepCard(ds, turnId, { kind: 'legacy', messageId }, nextStepIo);
  noteNextStepSuggestion(ds, turnId, '继续', nextStepIo);
  await nextStepIdle(ds);
  expect(nextStepWrites).toEqual([`insert ${messageId}`]);
}

/** All text replied through the mocked Lark client in this test, joined. */
function repliedText(): string {
  return [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls]
    .map(call => String(call[2] ?? ''))
    .join('\n');
}

function expectedNotice(): string {
  return tr('daemon.ordinary_ingress_failed', undefined, localeForBot(APP));
}

describe('completed-turn XPI progression', () => {
  it('uses the durable owner turn even after the active-turn mirror was revoked', () => {
    const ds = seedThreadSession('om_thread_xpi_terminal_progress', 'seeded') as any;
    ds.activeInteractiveTurn = undefined;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_terminal_progress_123456',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' },
      proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_b', senderType: 'user' },
      phase: 'awaiting_owner',
      messages: [],
    }];

    expect(completedTurnHasCrossPrincipalFollower(ds, {
      turnId: 'owner-turn',
      status: 'completed',
    })).toBe(true);
    expect(completedTurnHasCrossPrincipalFollower(ds, {
      turnId: 'stale-turn',
      status: 'completed',
    })).toBe(false);
    ds.session.crossPrincipalInterruptions[0].phase = 'owner_approved';
    expect(completedTurnHasCrossPrincipalFollower(ds, {
      turnId: 'later-owner-turn',
      status: 'completed',
    })).toBe(true);
    expect(completedTurnHasCrossPrincipalFollower(ds, {
      turnId: 'owner-turn',
      status: 'failed',
    })).toBe(false);
  });
});

describe('ordinary ingress terminal failure → actionable notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.getChatMode.mockResolvedValue('group');
    mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
    mocks.resolveTargetAppOpenId.mockImplementation(async (_appId: string, unionId: string) => ({
      status: 'resolved' as const,
      openId: `ou_target_${unionId.slice(3)}`,
    }));
    mocks.sessions.clear();
    messageAckRegistry.clear();
    mocks.forkWorker.mockImplementation((ds: any) => {
      ds.worker = { killed: false, send: vi.fn() };
    });
    mocks.scanMultipleProjects.mockReturnValue([]);
    mocks.getAvailableBots.mockResolvedValue([]);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    mocks.sendWorkerInput.mockReset().mockReturnValue(true);
    mocks.updateCodexCliEffort.mockReset().mockResolvedValue({ status: 'future_only', reason: 'cli_next_turn' });
    activeSessions.clear();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
    });
    bot.resolvedAllowedUsers = [OWNER];
  });

  it('runs an attached effort task through ordinary admission and propagates acceptance', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_task';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    const ctx = makeCtx(anchor, 'om_effort_task_input');
    await handleThreadReply(makeEventData(ctx.messageId, '/effort ultra 检查投递', anchor), ctx);
    expect(mocks.updateCodexCliEffort).toHaveBeenCalledWith(
      ds, 'ultra', undefined, expect.any(Function), { source: 'command', setBy: OWNER },
    );
    const canCommit = mocks.updateCodexCliEffort.mock.calls[0]![3];
    expect(canCommit()).toBe(true);
    getBot(APP).resolvedAllowedUsers = ['ou_other_owner'];
    expect(canCommit()).toBe(false);
    expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
    expect(mocks.sendWorkerInput.mock.calls[0][1].content).toContain('检查投递');
    expect(mocks.sendWorkerInput.mock.calls[0][1].content).not.toContain('/effort ultra');
    expect(ctx.ingressAdmission.admitted).toBe(true);
  });

  it('never sends the attached task to a worker replaced during resource preparation', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_resource_race';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    mocks.downloadResources.mockImplementationOnce(async () => {
      ds.worker = { killed: false, send: vi.fn() } as any;
      ds.session.workerGeneration = 2;
      return { attachments: [], needLogin: false };
    });
    await handleThreadReply(makeEventData('om_effort_race', '/effort ultra 检查投递', anchor), makeCtx(anchor, 'om_effort_race'));
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(repliedText()).toContain('附带任务未投递');
  });

  it('keeps an OAuth-looking URL in the attached task on the model input path', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_url';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    const task = 'http://127.0.0.1:1455/auth/callback?code=example';
    await handleThreadReply(makeEventData('om_effort_url_task', '/effort ultra ' + task, anchor), makeCtx(anchor, 'om_effort_url_task'));
    expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
    expect(mocks.sendWorkerInput.mock.calls[0][1].content).toContain(task);
  });

  it('propagates a canonical durable-primary retry without submitting a second task', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_primary_retry';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    ds.cliReady = false;
    const ctx = { ...makeCtx(anchor, 'om_effort_primary_task'),
      durablePrimaryDispatch: { attempt: 1, signal: new AbortController().signal } };
    await handleThreadReply(makeEventData(ctx.messageId, '/effort ultra 检查投递', anchor), ctx);
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ctx.ingressAdmission.retryReason).toBeTruthy();
    expect(repliedText()).not.toContain('附带任务未投递');
  });

  it('does not invite a retry after input acceptance even if persistence fails', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_post_accept';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    mocks.sendWorkerInput.mockImplementationOnce(() => {
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('post-accept persistence'); });
      return true;
    });
    const ctx = makeCtx(anchor, 'om_effort_post_accept_task');
    await handleThreadReply(makeEventData(ctx.messageId, '/effort ultra 检查投递', anchor), ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
    expect(ctx.ingressAdmission.admitted).toBe(true);
    expect(repliedText()).not.toContain('附带任务未投递');
  });

  it('preserves post image resources on the ordinary attached-task path', async () => {
    getBot(APP).config.cliId = 'codex';
    const anchor = 'om_effort_image';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.session.cliId = 'codex';
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-1';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.hasHistory = true;
    const event = makeEventData('om_effort_image_task', '', anchor);
    event.message.message_type = 'post';
    event.message.content = JSON.stringify({ zh_cn: { title: '', content: [[
      { tag: 'text', text: '/effort ultra 检查这张图' }, { tag: 'img', image_key: 'img_effort' },
    ]] } });
    await handleThreadReply(event, makeCtx(anchor, 'om_effort_image_task'));
    expect(mocks.downloadResources).toHaveBeenCalledWith(APP, 'om_effort_image_task',
      expect.arrayContaining([expect.objectContaining({ type: 'image', key: 'img_effort' })]), OWNER,
      undefined, 'host', expect.objectContaining({ senderType: 'user', senderIsBot: false }));
    expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
  });

  describe('attached effort task cross-principal admission', () => {
    let previousXpi: string | undefined;

    beforeEach(() => {
      previousXpi = process.env.BOTMUX_XPI_ENABLED;
      process.env.BOTMUX_XPI_ENABLED = 'true';
      getBot(APP).config.cliId = 'codex';
      mocks.updateSession.mockImplementation((session: any) => { mocks.sessions.set(session.sessionId, session); });
    });

    afterEach(() => {
      for (const ds of activeSessions.values()) clearTimeout(ds.crossPrincipalWaitTimer);
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    });

    function seedEffortXpiSession(anchor: string): DaemonSession {
      const ds = seedThreadSession(anchor, 'effort XPI task');
      ds.session.cliId = 'codex';
      ds.session.workerGeneration = 1;
      ds.session.cliSessionId = 'native-effort-xpi';
      ds.worker = { killed: false, send: vi.fn() } as any;
      ds.hasHistory = true;
      ds.activeInteractiveTurn = {
        turnId: 'om_existing_owner_turn',
        caller: { requestLarkAppId: APP, requestUserOpenId: 'ou_active_owner', senderType: 'user' },
        userPrompt: 'existing owner task',
      };
      // An already-running confirmation driver leaves staging observable
      // without starting an unrelated human-card wait in these ingress tests.
      ds.crossPrincipalInterruptionDriving = true;
      mocks.sessions.set(ds.session.sessionId, ds.session);
      return ds;
    }

    function seedEffortXpiPending(ds: DaemonSession, proposerOpenId = OWNER) {
      const record = {
        version: 1 as const,
        id: 'xpi_1234567890abcdef12345678',
        ownerTurnId: ds.activeInteractiveTurn!.turnId,
        owner: ds.activeInteractiveTurn!.caller,
        proposer: { requestLarkAppId: APP, requestUserOpenId: proposerOpenId, senderType: 'user' as const },
        phase: 'awaiting_classification' as const,
        messages: [{ turnId: 'om_existing_proposal', text: 'saved proposal', userPrompt: 'saved proposal', createdAt: NOW }],
      };
      ds.session.crossPrincipalInterruptions = [record];
      return record;
    }

    function taskNotSubmitted(task: string): string {
      return tr('cmd.effort.task_not_submitted', { task }, localeForBot(APP));
    }

    it('rejects a worker replacement after the pending-choice await without persisting the attached task', async () => {
      const anchor = 'om_effort_xpi_await_race';
      const turnId = 'om_effort_xpi_raced_task';
      const task = 'check delivery after the await';
      const ds = seedEffortXpiSession(anchor);
      const originalWorker = ds.worker;
      const record = seedEffortXpiPending(ds, 'ou_other_proposer');
      const proposer = record.proposer;
      let preparationComplete = false;
      let candidateReadsAfterPreparation = 0;
      mocks.downloadResources.mockImplementationOnce(async () => {
        preparationComplete = true;
        return { attachments: [], needLogin: false };
      });
      // The stored candidate's identity is inspected by the real pending-choice
      // lookup. Arm the event only after resource preparation so the earlier
      // command-choice lookup cannot fire it. The queued worker event runs
      // before staging resumes; no staging/currentness function is mocked.
      Object.defineProperty(record, 'proposer', {
        configurable: true,
        enumerable: true,
        get() {
          if (preparationComplete) {
            candidateReadsAfterPreparation++;
            queueMicrotask(() => {
              ds.worker = { killed: false, send: vi.fn() } as any;
              ds.session.workerGeneration = 2;
            });
          }
          return proposer;
        },
      });
      const persistedTurns: string[][] = [];
      mocks.updateSession.mockImplementation((session: any) => {
        persistedTurns.push((session.crossPrincipalInterruptions ?? [])
          .flatMap((item: any) => item.messages.map((message: any) => message.turnId)));
        mocks.sessions.set(session.sessionId, session);
      });
      const ctx = makeCtx(anchor, turnId);

      await handleThreadReply(makeEventData(turnId, '/effort ultra ' + task, anchor), ctx);

      expect(candidateReadsAfterPreparation).toBe(1);
      expect(ds.worker).not.toBe(originalWorker);
      expect(ds.session.workerGeneration).toBe(2);
      expect(ctx.ingressAdmission.admitted).toBe(false);
      expect(ds.session.crossPrincipalInterruptions).toHaveLength(1);
      expect(ds.session.crossPrincipalInterruptions![0]).toBe(record);
      expect(persistedTurns.flat()).not.toContain(turnId);
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect(repliedText()).toContain(taskNotSubmitted(task));
    });

    it('admits the attached task when its full-text choice settles an existing proposer record', async () => {
      const anchor = 'om_effort_xpi_settled';
      const turnId = 'om_effort_xpi_settled_task';
      const task = '建议';
      const ds = seedEffortXpiSession(anchor);
      const record = seedEffortXpiPending(ds);
      const beforeMessages = structuredClone(record.messages);
      const ctx = makeCtx(anchor, turnId);

      await handleThreadReply(makeEventData(turnId, '/effort ultra ' + task, anchor), ctx);

      expect(ctx.ingressAdmission.admitted).toBe(true);
      expect(ds.session.crossPrincipalInterruptions).toEqual([
        expect.objectContaining({ id: record.id, phase: 'awaiting_owner', ownerWaitDeadlineAt: expect.any(Number) }),
      ]);
      expect(ds.session.crossPrincipalInterruptions![0].messages).toEqual(beforeMessages);
      expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect(repliedText()).not.toContain(taskNotSubmitted(task));
    });

    it('admits and persists a newly inserted cross-principal attached task', async () => {
      const anchor = 'om_effort_xpi_inserted';
      const turnId = 'om_effort_xpi_inserted_task';
      const task = 'check the newly staged delivery';
      const ds = seedEffortXpiSession(anchor);
      const ctx = makeCtx(anchor, turnId);
      const persistedProposals: unknown[] = [];
      mocks.updateSession.mockImplementation((session: any) => {
        persistedProposals.push(structuredClone(session.crossPrincipalInterruptions));
        mocks.sessions.set(session.sessionId, session);
      });

      await handleThreadReply(makeEventData(turnId, '/effort ultra ' + task, anchor), ctx);

      expect(ctx.ingressAdmission.admitted).toBe(true);
      expect(ds.session.crossPrincipalInterruptions).toEqual([expect.objectContaining({
        ownerTurnId: ds.activeInteractiveTurn!.turnId,
        phase: 'awaiting_classification',
        proposer: expect.objectContaining({ requestUserOpenId: OWNER }),
        messages: [expect.objectContaining({ turnId, text: task, userPrompt: expect.stringContaining(task) })],
      })]);
      expect(persistedProposals).toContainEqual(ds.session.crossPrincipalInterruptions);
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect(repliedText()).not.toContain(taskNotSubmitted(task));
    });

    it('admits a duplicate staged attached task without adding a second record or message', async () => {
      const anchor = 'om_effort_xpi_merged';
      const turnId = 'om_effort_xpi_merged_task';
      const task = 'check the idempotent staged delivery';
      const ds = seedEffortXpiSession(anchor);
      await handleThreadReply(makeEventData(turnId, '/effort ultra ' + task, anchor), makeCtx(anchor, turnId));
      const record = ds.session.crossPrincipalInterruptions![0];
      const beforeMessages = structuredClone(record.messages);
      const ctx = makeCtx(anchor, turnId);
      mocks.updateSession.mockClear();
      mocks.replyMessage.mockClear();
      mocks.sendMessage.mockClear();

      await handleThreadReply(makeEventData(turnId, '/effort ultra ' + task, anchor), ctx);

      expect(ctx.ingressAdmission.admitted).toBe(true);
      expect(ds.session.crossPrincipalInterruptions).toHaveLength(1);
      expect(ds.session.crossPrincipalInterruptions![0]).toBe(record);
      expect(record.phase).toBe('awaiting_classification');
      expect(record.messages).toEqual(beforeMessages);
      expect(mocks.sessions.get(ds.session.sessionId).crossPrincipalInterruptions)
        .toEqual([expect.objectContaining({ id: record.id, messages: beforeMessages })]);
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect(repliedText()).not.toContain(taskNotSubmitted(task));
    });
  });

  it('thread reply delivery failure replies with the notice and rethrows the original error', async () => {
    const anchor = 'om_thread_root';
    seedThreadSession(anchor, 'seeded');
    mocks.downloadResources.mockRejectedValue(new Error('boom: durable store offline'));

    await expect(
      handleThreadReply(makeEventData('om_msg_1', 'hello world', anchor), makeCtx(anchor, 'om_msg_1')),
    ).rejects.toThrow('boom: durable store offline');

    expect(repliedText()).toContain(expectedNotice());
  });

  it('a failing notice never masks the original delivery error', async () => {
    const anchor = 'om_thread_root_2';
    seedThreadSession(anchor, 'seeded');
    mocks.downloadResources.mockRejectedValue(new Error('boom: original failure'));
    mocks.replyMessage.mockRejectedValue(new Error('lark transport down'));
    mocks.sendMessage.mockRejectedValue(new Error('lark transport down'));

    await expect(
      handleThreadReply(makeEventData('om_msg_2', 'hello again', anchor), makeCtx(anchor, 'om_msg_2')),
    ).rejects.toThrow('boom: original failure');
  });

  it('new topic delivery failure replies with the notice and rethrows', async () => {
    mocks.downloadResources.mockRejectedValue(new Error('boom: new topic ingest'));

    await expect(
      handleNewTopic(makeEventData('om_msg_3', 'start a task'), makeCtx('om_msg_3', 'om_msg_3')),
    ).rejects.toThrow('boom: new topic ingest');

    expect(repliedText()).toContain(expectedNotice());
  });

  it('clears the previous failed label before reforking for a new thread reply', async () => {
    const anchor = 'om_thread_refork_failure';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.failedIdleTurnId = 'om_old_failed';
    ds.silentIdleTurnId = 'om_old_silent';
    ds.completedIdleTurnId = 'om_old_completed';
    await handleThreadReply(makeEventData('om_refork_new', 'new task', anchor), makeCtx(anchor, 'om_refork_new'));
    expect(mocks.forkWorker).toHaveBeenCalled();
    expect(ds.currentTurnId).toBe('om_refork_new');
    expect(ds.failedIdleTurnId).toBeUndefined();
    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(ds.completedIdleTurnId).toBeUndefined();
  });

  it('takes the previous turn\'s「下一步」row off when a reply re-forks the worker', async () => {
    const anchor = 'om_thread_refork_next_step';
    const ds = seedThreadSession(anchor, 'seeded');
    // The worker went away (suspend / crash) after the previous turn's row went on.
    await seedNextStepRow(ds, 'om_turn_before', 'om_card_before');
    await handleThreadReply(makeEventData('om_turn_refork', 'new task', anchor), makeCtx(anchor, 'om_turn_refork'));
    expect(mocks.forkWorker).toHaveBeenCalled();
    await nextStepIdle(ds);
    expect(nextStepWrites).toEqual(['insert om_card_before', 'remove om_card_before']);
    // The re-forked turn is the latest one: its own card gets its row.
    noteNextStepCard(ds, 'om_turn_refork', { kind: 'legacy', messageId: 'om_card_refork' }, nextStepIo);
    noteNextStepSuggestion(ds, 'om_turn_refork', '合码', nextStepIo);
    await nextStepIdle(ds);
    expect(nextStepWrites).toEqual(['insert om_card_before', 'remove om_card_before', 'insert om_card_refork']);
  });

  it('cold-resumes the same dormant session and native CLI lineage from its original Lark anchor', async () => {
    const anchor = 'om_thread_dormant_cold_resume';
    const turnId = 'om_dormant_follow_up';
    const ds = seedThreadSession(anchor, 'dormant seeded') as any;
    const sessionId = ds.session.sessionId;
    ds.hasHistory = true;
    ds.worker = null;
    ds.session.suspendedColdResume = true;
    ds.session.cliId = 'claude-code';
    ds.session.cliSessionId = 'native-cli-lineage-42';
    ds.lastCliInput = 'previous accepted turn';
    ds.session.lastCliInput = 'previous accepted turn';
    mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, options: any) => {
      expect(target).toBe(ds);
      expect(options).toMatchObject({ resume: true, turnId });
      expect(target.session.sessionId).toBe(sessionId);
      expect(target.session.cliSessionId).toBe('native-cli-lineage-42');
      target.worker = { killed: false, send: vi.fn() };
      return true;
    });

    await handleThreadReply(
      makeEventData(turnId, 'continue from the dormant context', anchor),
      makeCtx(anchor, turnId),
    );

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(activeSessions.get(sessionKey(anchor, APP))).toBe(ds);
    expect(ds.session.sessionId).toBe(sessionId);
    expect(ds.session.cliSessionId).toBe('native-cli-lineage-42');
    expect(ds.lastCliInput).toContain('continue from the dormant context');
    expect(ds.session.lastCliInput).toContain('continue from the dormant context');
  });

  it('reforks a dead durable-primary worker and waits for provider submission proof', async () => {
    const anchor = 'om_thread_primary_dead_worker';
    const turnId = 'om_primary_after_worker_exit';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.worker = null;
    ds.cliReady = false;
    ds.workerGeneration = 4;
    ds.session.workerGeneration = 4;
    ds.session.backendType = 'remote-runner';
    ds.session.cliId = 'remote-runner';
    const ctx = makeCtx(anchor, turnId);
    ctx.durablePrimaryDispatch = {
      attempt: 7,
      signal: new AbortController().signal,
    };
    ctx.queuePostAdmissionOutput = vi.fn();

    mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
      expect(resume).toMatchObject({
        resume: true,
        turnId,
        dispatchAttempt: 7,
        durablePrimaryInbox: true,
      });
      target.workerGeneration = 5;
      target.session.workerGeneration = 5;
      target.worker = { killed: false, send: vi.fn() };
      options.onAdmission?.('accepted');
      setImmediate(() => {
        __testOnly_recordDurablePrimaryInputCommit(target, {
          type: 'turn_input_committed',
          turnId,
          dispatchAttempt: 7,
          durablePrimaryInbox: true,
        }, 5);
      });
      return true;
    });

    await handleThreadReply(makeEventData(turnId, 'continue after worker exit', anchor), ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.durablePrimaryInputCommits).toEqual([
      expect.objectContaining({ turnId, dispatchAttempt: 7, workerGeneration: 5 }),
    ]);
    expect(ctx.ingressAdmission).toEqual({ admitted: true });
  });

  it('replays a queued activation journal after worker death before the durable follower', async () => {
    const anchor = 'om_thread_primary_queued_recovery';
    const openingTurnId = 'om_primary_queued_opening';
    const followerTurnId = 'om_primary_queued_follower';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.worker = null;
    ds.cliReady = false;
    ds.initialStartPending = false;
    ds.initialStartClaimToken = undefined;
    ds.session.backendType = 'remote-runner';
    ds.session.cliId = 'remote-runner';
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationToken = 'activation-token';
    ds.session.queuedActivationInput = { content: 'OPENING_N' };
    ds.session.queuedActivationTurnId = openingTurnId;
    ds.session.queuedActivationDispatchAttempt = 4;
    ds.session.queuedActivationResume = true;
    const ctx = makeCtx(anchor, followerTurnId);
    ctx.durablePrimaryDispatch = {
      attempt: 8,
      signal: new AbortController().signal,
    };
    ctx.queuePostAdmissionOutput = vi.fn();

    mocks.forkWorker.mockImplementationOnce((target: any, input: any, resume: any) => {
      expect(input).toEqual({ content: 'OPENING_N' });
      expect(resume).toMatchObject({
        resume: true,
        turnId: openingTurnId,
        dispatchAttempt: 4,
      });
      target.worker = { killed: false, send: vi.fn() };
      return true;
    });

    await handleThreadReply(
      makeEventData(followerTurnId, 'FOLLOWER_N1', anchor),
      ctx,
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: followerTurnId,
        dispatchAttempt: 8,
        cliInput: expect.objectContaining({ content: expect.stringContaining('FOLLOWER_N1') }),
      }),
    ]);
    expect(ctx.ingressAdmission).toEqual({ admitted: true });
  });

  it('retries a dead durable-primary worker while another handler owns the start claim', async () => {
    const anchor = 'om_thread_primary_live_start_claim';
    const turnId = 'om_primary_during_live_start_claim';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.worker = null;
    ds.cliReady = false;
    ds.initialStartPending = true;
    ds.initialStartClaimToken = 'other-handler-claim';
    ds.session.backendType = 'remote-runner';
    ds.session.cliId = 'remote-runner';
    const ctx = makeCtx(anchor, turnId);
    ctx.durablePrimaryDispatch = {
      attempt: 2,
      signal: new AbortController().signal,
    };
    ctx.queuePostAdmissionOutput = vi.fn();

    await handleThreadReply(makeEventData(turnId, 'must wait', anchor), ctx);

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ctx.ingressAdmission).toEqual({
      admitted: false,
      retryReason: 'session has an unfinished turn',
    });
  });

  it('retries a dead durable-primary worker while repository selection is pending', async () => {
    const anchor = 'om_thread_primary_pending_repo';
    const turnId = 'om_primary_during_pending_repo';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.worker = null;
    ds.cliReady = false;
    ds.pendingRepo = true;
    ds.initialStartPending = false;
    ds.initialStartClaimToken = undefined;
    ds.session.backendType = 'remote-runner';
    ds.session.cliId = 'remote-runner';
    const ctx = makeCtx(anchor, turnId);
    ctx.durablePrimaryDispatch = {
      attempt: 3,
      signal: new AbortController().signal,
    };
    ctx.queuePostAdmissionOutput = vi.fn();

    await handleThreadReply(makeEventData(turnId, 'must wait for repository', anchor), ctx);

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ctx.ingressAdmission).toEqual({
      admitted: false,
      retryReason: 'session has an unfinished turn',
    });
  });

  it('clears the previous failed label before reforking for a document comment', async () => {
    const anchor = 'om_doc_refork_failure';
    const ds = seedThreadSession(anchor, 'seeded');
    mocks.sessions.set(ds.session.sessionId, ds.session);
    ds.failedIdleTurnId = 'old-doc-failure';
    ds.silentIdleTurnId = 'old-doc-silence';
    ds.completedIdleTurnId = 'old-doc-completion';
    const sub: DocSubscription = { fileToken: 'doc_refork_fixture', fileType: 'docx', sessionAnchor: anchor,
      sessionId: ds.session.sessionId, scope: 'thread', chatId: CHAT, commentTriggerMode: 'mention-only', ownerOpenId: OWNER, createdAt: Date.now() };
    putDocSubscription(mocks.dataDir, APP, sub);
    mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, _options: unknown, admission: any) => {
      target.worker = { killed: false, send: vi.fn() };
      admission.onAdmission('accepted');
      return target.worker;
    });
    expect(await __testOnly_handleDocComment({ larkAppId: APP, sub, commentId: 'comment_refork_new', text: 'new comment', authorOpenId: OWNER })).toBe(true);
    expect(mocks.forkWorker).toHaveBeenCalled();
    expect(ds.currentTurnId).toBe('comment_refork_new');
    expect(ds.failedIdleTurnId).toBeUndefined();
    expect(ds.silentIdleTurnId).toBeUndefined();
    expect(ds.completedIdleTurnId).toBeUndefined();
  });

  it('takes the previous turn\'s「下一步」row off when a document comment re-forks the worker', async () => {
    const anchor = 'om_doc_refork_next_step';
    const ds = seedThreadSession(anchor, 'seeded');
    mocks.sessions.set(ds.session.sessionId, ds.session);
    const sub: DocSubscription = { fileToken: 'doc_refork_next_step', fileType: 'docx', sessionAnchor: anchor,
      sessionId: ds.session.sessionId, scope: 'thread', chatId: CHAT, commentTriggerMode: 'mention-only', ownerOpenId: OWNER, createdAt: Date.now() };
    putDocSubscription(mocks.dataDir, APP, sub);
    // The real forkWorker also takes the admission callbacks the mock's type omits.
    mocks.forkWorker.mockImplementationOnce(((target: any, _input: unknown, _options: unknown, admission: any) => {
      target.worker = { killed: false, send: vi.fn() };
      admission.onAdmission('accepted');
      return target.worker;
    }) as (ds: any) => void);
    await seedNextStepRow(ds, 'om_turn_before_comment', 'om_card_before_comment');
    expect(await __testOnly_handleDocComment({ larkAppId: APP, sub, commentId: 'comment_refork_next_step', text: 'new comment', authorOpenId: OWNER })).toBe(true);
    expect(mocks.forkWorker).toHaveBeenCalled();
    await nextStepIdle(ds);
    expect(nextStepWrites).toEqual(['insert om_card_before_comment', 'remove om_card_before_comment']);
  });

  it('successful delivery sends no failure notice', async () => {
    const anchor = 'om_thread_root_3';
    const ds = seedThreadSession(anchor, 'seeded');
    (ds as any).worker = { killed: false, send: vi.fn() };

    await handleThreadReply(makeEventData('om_msg_4', 'all good'), makeCtx(anchor, 'om_msg_4'));

    expect(repliedText()).not.toContain(expectedNotice());
  });

  it('waits through an executable replacement and admits the same refork input once', async () => {
    vi.useFakeTimers();
    try {
      const anchor = 'om_thread_transient_spawn_success';
      const ds = seedThreadSession(anchor, 'seeded');
      ds.hasHistory = true;
      const error = Object.assign(new Error("ENOEXEC: posix_spawn '/tmp/botmux'"), { code: 'ENOEXEC' });
      markTransientWorkerSpawnError(error);
      const inputs: any[] = [];
      mocks.forkWorker.mockImplementationOnce(() => { throw error; });
      mocks.forkWorker.mockImplementationOnce((target: any, input: any, _turn: any, options: any) => {
        inputs.push(input);
        target.worker = { killed: false, send: vi.fn() };
        options.onAdmission('accepted');
        return true;
      });
      const ctx = makeCtx(anchor, 'om_transient_spawn_success');
      const pending = handleThreadReply(makeEventData(ctx.messageId, 'resume after upgrade', anchor), ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      expect(ctx.ingressAdmission?.admitted).not.toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      await pending;

      expect(mocks.forkWorker).toHaveBeenCalledTimes(2);
      expect(inputs).toHaveLength(1);
      expect(mocks.forkWorker.mock.calls[1][1]).toEqual(mocks.forkWorker.mock.calls[0][1]);
      expect(ctx.ingressAdmission.admitted).toBe(true);
      expect(repliedText()).not.toContain(expectedNotice());
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the original resend notice only after the bounded spawn retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const anchor = 'om_thread_transient_spawn_exhausted';
      const ds = seedThreadSession(anchor, 'seeded');
      ds.hasHistory = true;
      const error = Object.assign(new Error("ETXTBSY: posix_spawn '/tmp/botmux'"), { code: 'ETXTBSY' });
      markTransientWorkerSpawnError(error);
      mocks.forkWorker.mockImplementation(() => { throw error; });
      const ctx = makeCtx(anchor, 'om_transient_spawn_exhausted');
      const pending = handleThreadReply(makeEventData(ctx.messageId, 'still upgrading', anchor), ctx);
      const rejection = expect(pending).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(60_000);
      await rejection;

      expect(mocks.forkWorker.mock.calls.length).toBeGreaterThan(1);
      expect(mocks.forkWorker.mock.calls.length).toBeLessThanOrEqual(10);
      expect(ctx.ingressAdmission?.admitted).not.toBe(true);
      expect(repliedText()).toContain(expectedNotice());
    } finally {
      vi.useRealTimers();
    }
  });

  it('freezes a blocked primary reply for post-admission durable delivery', async () => {
    const anchor = 'om_primary_blocked';
    const ds = seedThreadSession(anchor, 'seeded');
    const ctx = makeCtx(anchor, 'om_primary_turn');
    const queuePostAdmissionOutput = vi.fn();
    ctx.queuePostAdmissionOutput = queuePostAdmissionOutput;
    const gate = __testOnly_durablePrimaryWorkerAdmission(
      ctx,
      ds,
      'om_primary_turn',
    );
    expect(gate).toBeDefined();

    gate!.options.onAdmissionBlocked?.({
      content: 'Memory pressure is critical',
      turnId: 'om_primary_turn',
    });

    expect(queuePostAdmissionOutput).toHaveBeenCalledWith({
      target: { kind: 'reply', messageId: anchor, replyInThread: true },
      content: 'Memory pressure is critical',
      msgType: 'text',
      providerUuid: expect.stringMatching(/^admission_blocked_[a-f0-9]{24}$/),
      hookContext: {
        sessionId: ds.session.sessionId,
        turnId: 'om_primary_turn',
      },
    });

    gate!.options.marginalReclaimScheduled = true;
    gate!.markForkReturned();
    let settled = false;
    const waiting = gate!.waitIfMarginal().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate!.options.onAdmission?.('rejected');
    await waiting;
    expect(settled).toBe(true);

    const deferredAgain = __testOnly_durablePrimaryWorkerAdmission(
      ctx,
      ds,
      'om_primary_turn',
    )!;
    deferredAgain.options.marginalReclaimScheduled = true;
    deferredAgain.markForkReturned();
    deferredAgain.options.onAdmission?.('deferred');
    await expect(deferredAgain.waitIfMarginal()).resolves.toBeUndefined();
  });

  it('keeps the primary gate attached to marginal admission through the initial fork', async () => {
    const anchor = 'om_primary_marginal_initial';
    const ds = seedThreadSession(anchor, 'seeded');
    ds.pendingPrompt = 'start after reclaim';
    ds.pendingTurnId = 'om_primary_marginal_turn';
    const ctx = makeCtx(anchor, 'om_primary_marginal_turn');
    const queuePostAdmissionOutput = vi.fn();
    ctx.queuePostAdmissionOutput = queuePostAdmissionOutput;
    const gate = __testOnly_durablePrimaryWorkerAdmission(
      ctx,
      ds,
      'om_primary_marginal_turn',
    )!;
    const trustedCaller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      senderType: 'user' as const,
    };
    let forkOptions: any;
    mocks.forkWorker.mockImplementationOnce((_ds: any, _input: unknown, _turn: unknown, options: any) => {
      forkOptions = options;
      options.marginalReclaimScheduled = true;
      return true;
    });

    expect(forkReservedInitialSession(ds, [], trustedCaller, gate.options)).toBe(true);
    gate.markForkReturned();
    let settled = false;
    const waiting = gate.waitIfMarginal().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    forkOptions.onAdmissionBlocked({
      content: 'Memory pressure is critical',
      turnId: 'om_primary_marginal_turn',
    });
    forkOptions.onAdmission('rejected');
    await waiting;

    expect(settled).toBe(true);
    expect(queuePostAdmissionOutput).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Memory pressure is critical',
      providerUuid: expect.stringMatching(/^admission_blocked_[a-f0-9]{24}$/),
    }));
  });

  it('adds no generic notice when the refork was refused for a deleted working directory', async () => {
    // forkWorker already published the recovery card (or the "still missing"
    // line) before throwing; a second "请重发" message would contradict it.
    const anchor = 'om_thread_missing_dir';
    seedThreadSession(anchor, 'seeded');
    const error = new MissingWorkingDirError('/gone/worktree');
    mocks.forkWorker.mockImplementationOnce(() => { throw error; });

    await expect(
      handleThreadReply(makeEventData('om_missing_dir', 'resume please', anchor), makeCtx(anchor, 'om_missing_dir')),
    ).rejects.toBe(error);

    expect(mocks.forkWorker).toHaveBeenCalled();
    expect(repliedText()).not.toContain(expectedNotice());
  });

  it('a refused refork does not strand the start gate: the next message reaches forkWorker again', async () => {
    // After the user rebuilds the worktree (or switches directories) the next
    // message must start the CLI; a start claim left behind by the refused
    // attempt would buffer it forever instead.
    const anchor = 'om_thread_missing_dir_retry';
    const ds = seedThreadSession(anchor, 'seeded');
    mocks.forkWorker.mockImplementationOnce(() => { throw new MissingWorkingDirError('/gone/worktree'); });
    await expect(
      handleThreadReply(makeEventData('om_missing_first', 'first try', anchor), makeCtx(anchor, 'om_missing_first')),
    ).rejects.toBeInstanceOf(MissingWorkingDirError);
    expect(ds.initialStartClaimToken).toBeUndefined();

    mocks.forkWorker.mockClear();
    await handleThreadReply(makeEventData('om_missing_second', 'after rebuild', anchor), makeCtx(anchor, 'om_missing_second'));
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
  });

  it('reports a full shared-cwd queue as not accepted without marking ingress admitted', async () => {
    const ctx = makeCtx('om_thread_queue_full', 'om_msg_queue_full');
    ctx.ingressAdmission = { admitted: false };
    const error = new XpiSharedCwdQueueFullError('sess-full');

    await expect(notifyOrdinaryIngressFailure(ctx, error)).rejects.toBe(error);

    expect(ctx.ingressAdmission.admitted).toBe(false);
    expect(repliedText()).toContain(tr('daemon.xpi_shared_cwd_queue_full', undefined, localeForBot(APP)));
  });

  it.each([
    ['codex', 'Codex App'],
    ['antigravity', 'Antigravity'],
  ] as const)(
    'replies with /adopt guidance instead of the generic resend notice for %s adopt-only bots',
    async (target, label) => {
      const anchor = `om_thread_adopt_${target}`;
      const ctx = makeCtx(anchor, `om_msg_adopt_${target}`);
      ctx.ingressAdmission = { admitted: false };
      const error = new ExistingAppServerAdoptRequiredError(
        target,
        `this BotMux bot attaches only to an existing ${label} conversation; use /adopt first`,
      );

      await expect(notifyOrdinaryIngressFailure(ctx, error)).rejects.toBe(error);

      expect(ctx.ingressAdmission.admitted).toBe(false);
      expect(repliedText()).toContain(
        tr('daemon.existing_app_server_adopt_required', { target: label }, localeForBot(APP)),
      );
      expect(repliedText()).not.toContain(expectedNotice());
    },
  );

  it('terminalises historical XPI records without notifying when the switch is off', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'false';
    const ds = seedThreadSession('om_thread_xpi_disabled', 'seeded') as any;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_cccccccccccccccccccccccc',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_proposer', senderType: 'bot' as const },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'proposer-turn',
        text: 'historical input',
        userPrompt: 'historical input',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(ds.session.crossPrincipalInterruptionCancellations).toEqual([
      expect.objectContaining({
        id: 'xpi_cccccccccccccccccccccccc',
        reason: 'feature_disabled',
        messageTurnIds: ['proposer-turn'],
      }),
    ]);
    expect(repliedText()).toBe('');
  });

  it('cancels the pending XPI wait timer when the switch is disabled', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'false';
    vi.useFakeTimers();
    const timerFired = vi.fn();
    const ds = seedThreadSession('om_thread_xpi_timer_disabled', 'seeded') as any;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_dddddddddddddddddddddddd',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_proposer', senderType: 'bot' as const },
      phase: 'owner_waiting',
      messages: [{
        turnId: 'proposer-turn',
        text: 'historical input',
        userPrompt: 'historical input',
        createdAt: NOW,
      }],
    }];
    ds.crossPrincipalWaitTimer = setTimeout(timerFired, 1_000);
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.crossPrincipalWaitTimer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(timerFired).not.toHaveBeenCalled();
      expect(repliedText()).toBe('');
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      vi.useRealTimers();
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('terminalises an unclassified legacy bot message without publishing a control marker', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_xpi_legacy_bot', 'seeded') as any;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_eeeeeeeeeeeeeeeeeeeeeeee',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_proposer_bot', senderType: 'bot' as const },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'proposer-turn',
        text: 'bot input',
        userPrompt: 'bot input',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toBe('');
    expect(repliedText()).not.toContain('[botmux-xpi-control:');
    expect(repliedText()).not.toContain('ou_proposer_bot');
  });

  it('terminalises an expired bot wait without publishing a wait marker', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_xpi_legacy_bot_wait', 'seeded') as any;
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_ffffffffffffffffffffffff',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_proposer_bot', senderType: 'bot' as const },
      phase: 'awaiting_owner',
      ownerWaitDeadlineAt: Date.now() - 1,
      messages: [{
        turnId: 'proposer-turn',
        text: 'bot input',
        userPrompt: 'bot input',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toBe('');
    expect(repliedText()).not.toContain('[botmux-xpi-control:');
    expect(repliedText()).not.toContain('ou_proposer_bot');
  });

  it('applies a visible upfront bot choice without publishing a classification prompt', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_thread_xpi_upfront_choice';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    // Let this authenticated peer pass the ordinary talk/quota gate so the
    // integration case reaches the XPI diversion boundary.
    getBot(APP).resolvedAllowedUsers.push('ou_proposer_bot');
    ds.worker = { killed: false, send: vi.fn() };
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      userPrompt: 'owner clean prompt',
    };
    ds.lastUserPrompt = '<quote_context>transport wrapper</quote_context>\nowner clean prompt';

    try {
      await handleThreadReply(
        makeBotEventData(
          'om_bot_choice',
          '请把这项工作留给当前任务\n[botmux-as:v1:suggestion]',
          anchor,
        ),
        makeCtx(anchor, 'om_bot_choice'),
      );
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toEqual([
      expect.objectContaining({
        phase: 'awaiting_owner',
        ownerUserPrompt: 'owner clean prompt',
      }),
    ]);
    expect(ds.session.crossPrincipalInterruptions[0].messages[0].text)
      .toBe('请把这项工作留给当前任务');
    expect(repliedText()).not.toContain('[botmux-xpi-control:');
    expect(repliedText()).not.toContain('请选择');
  });

  it.each([XPI_BOT_OPEN_ID, 'ou_other'])('preserves an inline-only post mention into an independent child opening (%s)', async mentionId => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const mentioned = mentionId === XPI_BOT_OPEN_ID;
    const anchor = `om_thread_xpi_inline_${mentioned ? 'mentioned' : 'plain'}`;
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).botOpenId = XPI_BOT_OPEN_ID;
    ds.worker = { killed: false, send: vi.fn() };
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.workingDir = `${mocks.dataDir}/xpi-inline-${mentioned ? 'mentioned' : 'plain'}`;
    mkdirSync(ds.workingDir, { recursive: true });
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: 'ou_active_owner', senderType: 'user' as const },
    };
    // Keep the automatic classification driver from racing the durable-restore step.
    ds.crossPrincipalInterruptionDriving = true;
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await handleThreadReply(
        makeInlinePostEventData('om_inline_proposal', '请检查这项任务', anchor, mentionId),
        makeCtx(anchor, 'om_inline_proposal'),
      );
      const staged = ds.session.crossPrincipalInterruptions?.[0];
      expect(staged?.phase).toBe('awaiting_classification');
      expect(staged?.messages).toHaveLength(1);
      expect(staged?.messages[0].inlineMention).toBe(mentioned ? true : undefined);

      // The classification record, not object identity or the original raw post,
      // must carry the evidence through a daemon restart.
      ds.session.crossPrincipalInterruptions = JSON.parse(JSON.stringify([staged]));
      mocks.sessions.set(ds.session.sessionId, ds.session);
      ds.crossPrincipalInterruptionDriving = false;
      await handleThreadReply(
        makeEventData('om_inline_choice', '[botmux-as:v1:independent]', anchor),
        makeCtx(anchor, 'om_inline_choice'),
      );

      const child = [...activeSessions.values()].find(candidate =>
        candidate !== ds && candidate.session.rootMessageId === 'om_top') as any;
      expect(child).toBeDefined();
      expect(child.pendingMentions ?? []).toEqual([]);
      ds.activeInteractiveTurn = undefined;
      await driveCrossPrincipalInterruptions(ds);
      const queued = child.session.xpiSharedCwdQueuedTurns?.find((turn: any) => turn.turnId === 'om_top');
      expect(queued).toMatchObject({ turnId: 'om_top', explicitMention: mentioned });
      expect(child.turnExplicitMentions?.has('om_top') ?? false).toBe(mentioned);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('freezes inline post mention evidence into the worker reroute envelope', async () => {
    const anchor = 'om_thread_inline_reroute_envelope';
    const turnId = 'om_effort_inline_reroute';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).botOpenId = XPI_BOT_OPEN_ID;
    ds.worker = { killed: false, send: vi.fn() };
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.session.cliSessionId = 'native-reroute';
    ds.hasHistory = true;

    await handleThreadReply(
      makeInlinePostEventData(turnId, '检查这条消息', anchor, XPI_BOT_OPEN_ID),
      makeCtx(anchor, turnId),
    );

    const forwarded = mocks.sendWorkerInput.mock.calls.find(call => call[2] === turnId);
    expect(forwarded?.[0]).toBe(ds);
    expect(forwarded?.[1].rerouteEnvelope).toMatchObject({ turnId, inlineMention: true });
  });

  it.each([
    { mode: 'dead-leased', live: false, leaseHeld: true, expectedForkCalls: 0 },
    { mode: 'live-leased', live: true, leaseHeld: true, expectedForkCalls: 0 },
    { mode: 'live-acquired', live: true, leaseHeld: false, expectedForkCalls: 0 },
    { mode: 'refork-rejected', live: false, leaseHeld: false, expectedForkCalls: 1 },
  ])('preserves the inline mention and Queue policy through shared-cwd dispatch ($mode)', async ({ mode, live, leaseHeld, expectedForkCalls }) => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = `om_thread_inline_refork_restart_${mode}`;
    const turnId = `om_inline_refork_restart_${mode}`;
    const groupId = `xpi:inline-refork-restart-${mode}`;
    const coordinatorId = `sess-inline-refork-coordinator-${mode}`;
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).botOpenId = XPI_BOT_OPEN_ID;
    ds.hasHistory = true;
    ds.session.cliSessionId = `native-refork-restart-${mode}`;
    Object.assign(ds.session, {
      cliId: 'codex-app',
      codexAppFollowUpMode: { mode: 'queue', revision: 1 },
      xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
    });
    if (live) {
      ds.worker = { killed: false, connected: true, send: vi.fn() };
      ds.workerGeneration = ds.session.workerGeneration = 1;
    }
    const coordinator = {
      sessionId: coordinatorId,
      chatId: CHAT,
      rootMessageId: `om_inline_refork_coordinator_${mode}`,
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
      ...(leaseHeld ? {
        xpiSharedCwdAdmissionLease: {
          version: 1 as const,
          groupId,
          holderSessionId: coordinatorId,
          turnId: 'om_other_active_turn',
          workerGeneration: 1,
          acquiredAt: NOW,
        },
      } : {}),
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      // leased: queue before any fork. refork-rejected: queue only after the
      // mocked fork returns without admission. Both must retain the same evidence.
      await handleThreadReply(
        makeInlinePostEventData(turnId, '检查这条消息', anchor, XPI_BOT_OPEN_ID),
        makeCtx(anchor, turnId),
      );
      const queued = mocks.sessions.get(ds.session.sessionId)
        .xpiSharedCwdQueuedTurns?.find((turn: any) => turn.turnId === turnId);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(expectedForkCalls);
      expect(queued).toMatchObject({
        turnId,
        explicitMention: true,
        dispatchState: mode === 'live-acquired' ? 'attempting' : 'queued',
        cliInput: { codexAppReceiveSteer: true },
      });
      expect(queued.cliInput.codexAppSteerable).toBeUndefined();
      expect(ds.turnExplicitMentions?.has(turnId)).toBe(true);
      if (mode === 'live-acquired') return;

      // Restart loses only runtime memory; the durable queue survives.
      ds.turnExplicitMentions = new Set<string>();
      ds.session.xpiSharedCwdQueuedTurns = structuredClone(
        mocks.sessions.get(ds.session.sessionId).xpiSharedCwdQueuedTurns,
      );
      coordinator.xpiSharedCwdAdmissionLease = undefined;
      mocks.sessions.set(coordinator.sessionId, coordinator);
      const send = vi.fn((_message: unknown, ack?: (error: Error | null) => void) => {
        ack?.(null);
        return true;
      });
      ds.worker = { killed: false, connected: true, send } as any;
      ds.workerGeneration = 1;
      ds.session.workerGeneration = 1;

      expect(await driveNextXpiSharedCwdTurn(groupId)).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'message', turnId, codexAppReceiveSteer: true });
      expect(ds.turnExplicitMentions?.has(turnId)).toBe(true);
    } finally {
      __testOnly_resetOrdinaryImDeliveries();
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  // B/C 站点：dead-worker grouped refork 走 forkAdoptWorker（adopt 会话）或
  // forkWorker（普通会话）时，显式 @ 判定在 onWorkerGenerationReserved 回调里
  // 作为 claimExact 的 explicitMention 入 durable 队列。默认 fork mock 不触发
  // 回调，这里让 mock 在 reservation 边界同步 firing，断言证据落到 claim 记录。
  async function seedGroupedCallbackStampRefork(kind: 'normal' | 'adopt') {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const tag = kind === 'normal' ? 'c' : 'b';
    const anchor = `om_thread_inline_callback_stamp_${tag}`;
    const turnId = `om_inline_callback_stamp_${tag}`;
    const groupId = `xpi:inline-callback-stamp-${tag}`;
    const coordinatorId = `sess-inline-callback-coordinator-${tag}`;
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).botOpenId = XPI_BOT_OPEN_ID;
    ds.hasHistory = true;
    ds.session.cliSessionId = `native-callback-stamp-${tag}`;
    Object.assign(ds.session, {
      xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
    });
    if (kind === 'adopt') ds.adoptedFrom = { sessionId: `adopted-source-${tag}` };
    const coordinator = {
      sessionId: coordinatorId,
      chatId: CHAT,
      rootMessageId: `om_inline_callback_coordinator_${tag}`,
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    mocks.sessions.set(ds.session.sessionId, ds.session);
    return { previousXpi, anchor, turnId, ds };
  }

  it('pins the inline-mention stamp through the normal fork reservation callback (C site)', async () => {
    const { previousXpi, anchor, turnId, ds } = await seedGroupedCallbackStampRefork('normal');
    mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, options: any) => {
      options?.onWorkerGenerationReserved?.(1);
      target.worker = { killed: false, connected: true, send: vi.fn() };
      return true;
    });
    try {
      await handleThreadReply(
        makeInlinePostEventData(turnId, '检查这条消息', anchor, XPI_BOT_OPEN_ID),
        makeCtx(anchor, turnId),
      );
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      const queued = mocks.sessions.get(ds.session.sessionId)
        .xpiSharedCwdQueuedTurns?.find((turn: any) => turn.turnId === turnId);
      expect(queued).toMatchObject({ turnId, explicitMention: true, dispatchState: 'attempting' });
      expect(ds.turnExplicitMentions?.has(turnId)).toBe(true);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('pins the inline-mention stamp through the adopt fork reservation callback (B site)', async () => {
    const { previousXpi, anchor, turnId, ds } = await seedGroupedCallbackStampRefork('adopt');
    mocks.forkAdoptWorker.mockImplementation((target: any, options: any) => {
      options?.onWorkerGenerationReserved?.(1);
      target.worker = { killed: false, connected: true, send: vi.fn() };
      return 'accepted';
    });
    try {
      await handleThreadReply(
        makeInlinePostEventData(turnId, '检查这条消息', anchor, XPI_BOT_OPEN_ID),
        makeCtx(anchor, turnId),
      );
      expect(mocks.forkAdoptWorker).toHaveBeenCalledTimes(1);
      const queued = mocks.sessions.get(ds.session.sessionId)
        .xpiSharedCwdQueuedTurns?.find((turn: any) => turn.turnId === turnId);
      expect(queued).toMatchObject({ turnId, explicitMention: true, dispatchState: 'attempting' });
      expect(ds.turnExplicitMentions?.has(turnId)).toBe(true);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it.each(['请另开任务处理', '请更新任务 t8ed2 的进展。'])('creates an independent bot task while busy without addressing the proposer: %s', async body => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_thread_xpi_bot_independent';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).resolvedAllowedUsers.push('ou_proposer_bot');
    ds.worker = { killed: false, send: vi.fn() };
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.workingDir = `${mocks.dataDir}/xpi-independent-non-git`;
    mkdirSync(ds.workingDir, { recursive: true });
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
    };
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await handleThreadReply(
        makeBotEventData(
          'om_bot_independent_choice',
          `${body}\n[botmux-as:v1:independent]`,
          anchor,
        ),
        makeCtx(anchor, 'om_bot_independent_choice'),
      );
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    const childRootCall = mocks.sendMessage.mock.calls.find(call =>
      String(call[2] ?? '').includes('已为这条独立任务创建隔离话题'));
    expect(childRootCall).toBeDefined();
    expect(String(childRootCall?.[2] ?? '')).not.toContain('<at');
    expect(String(childRootCall?.[2] ?? '')).not.toContain('ou_proposer_bot');
  });

  it('resolves a cross-app human before creating an independent task and stores only the target-app open_id', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_xpi_human_independent', 'seeded') as any;
    ds.workingDir = `${mocks.dataDir}/xpi-human-independent-non-git`;
    mkdirSync(ds.workingDir, { recursive: true });
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_human_independent_1234',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'preparing_independent',
      messages: [{
        turnId: 'om_human_independent_choice',
        text: '请单独检查这项任务',
        userPrompt: '请单独检查这项任务',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    const childRootCall = mocks.sendMessage.mock.calls.find(call =>
      String(call[2] ?? '').includes('已为这条独立任务创建隔离话题'));
    expect(String(childRootCall?.[2] ?? '')).toContain('<at id=ou_target_proposer></at>');
    expect(String(childRootCall?.[2] ?? '')).not.toContain('ou_foreign_source_app');
    const child = [...mocks.sessions.values()].find((session: any) =>
      session.sessionId !== ds.session.sessionId && session.rootMessageId === 'om_top');
    expect(child).toMatchObject({
      ownerOpenId: 'ou_target_proposer',
      ownerUnionId: 'on_proposer',
      creatorOpenId: 'ou_target_proposer',
      lastCallerOpenId: 'ou_target_proposer',
    });
    expect(child.ownerOpenId).not.toBe('ou_foreign_source_app');
    expect(child.creatorOpenId).not.toBe('ou_foreign_source_app');
    expect(child.lastCallerOpenId).not.toBe('ou_foreign_source_app');
  });


  describe('independent request source across asynchronous preparation', () => {
    let previousXpi: string | undefined;
    let previousRegistry: ReturnType<typeof getActiveSessionsRegistry>;
    let unavailable: Set<string>;
    let lookupFailed: Set<string>;
    let writes: string[];
    const SOURCE = 'om_independent_proposal';
    const ROOT = 'om_proposal_root';

    beforeEach(() => {
      previousXpi = process.env.BOTMUX_XPI_ENABLED;
      previousRegistry = getActiveSessionsRegistry();
      setActiveSessionsRegistry(activeSessions);
      process.env.BOTMUX_XPI_ENABLED = 'true';
      getBot(APP).config.topicUnavailablePolicy = 'stop';
      unavailable = new Set();
      lookupFailed = new Set();
      writes = [];
      mocks.getMessageDetail.mockReset().mockImplementation(async (_app, id) => {
        if (lookupFailed.has(id)) throw new Error('source lookup temporarily unavailable');
        return { items: [{ message_id: id, deleted: unavailable.has(id), ...(id === SOURCE ? { root_id: ROOT } : {}) }] };
      });
      mocks.sendMessage.mockImplementation(async (...args: any[]) => {
        await args[6]?.beforeWrite?.();
        writes.push(args[2]);
        return 'om_top';
      });
    });

    afterEach(() => {
      for (const ds of activeSessions.values()) clearTimeout(ds.crossPrincipalWaitTimer);
      setActiveSessionsRegistry(previousRegistry);
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    });

    function seedIndependent() {
      const ds = seedThreadSession('om_unrelated_owner_root', 'seeded') as any;
      ds.workingDir = `${mocks.dataDir}/xpi-source-parent`;
      mkdirSync(ds.workingDir, { recursive: true });
      const childDir = `${mocks.dataDir}/xpi-source-child`;
      mkdirSync(childDir, { recursive: true });
      ds.managedTurnOrigin = { turnId: 'unrelated-owner-turn', dispatchAttempt: 8, capability: 'owner-capability' };
      const record = {
        version: 1, id: 'xpi_source_guard', ownerTurnId: 'unrelated-owner-turn',
        owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' },
        proposer: { requestLarkAppId: APP, requestUserOpenId: 'ou_proposer', senderType: 'user' },
        phase: 'preparing_independent', independentWorkingDir: childDir,
        messages: [{ turnId: SOURCE, replyRootId: ROOT, inThread: true,
          text: 'check separately', userPrompt: 'check separately', createdAt: NOW }],
      };
      ds.session.crossPrincipalInterruptions = [record];
      mocks.sessions.set(ds.session.sessionId, ds.session);
      return { ds, record };
    }

    it.each(['withdrawn', 'unknown', 'lookup failed'])(
      'settles blocked sources and parks inconclusive sources without creating a root: %s', async kind => {
        const { ds, record } = seedIndependent();
        if (kind === 'withdrawn') unavailable.add(SOURCE);
        if (kind === 'unknown') mocks.getMessageDetail.mockResolvedValue({ items: [] });
        if (kind === 'lookup failed') mocks.getMessageDetail.mockRejectedValue(new Error('lookup unavailable'));
        await driveCrossPrincipalInterruptions(ds);
        expect(writes).toEqual([]);
        expect(mocks.createSession).not.toHaveBeenCalled();
        expect(mocks.forkWorker).not.toHaveBeenCalled();
        if (kind === 'withdrawn') {
          expect(record.phase).toBe('terminal_notice_pending');
          expect(ds.session.crossPrincipalInterruptions ?? []).not.toContain(record);
        } else {
          expect(record).toMatchObject({ phase: 'preparing_independent', sourceCheckRetry: { attempts: 1 } });
          expect(ds.crossPrincipalWaitTimer).toBeDefined();
        }
      });

    it('checks the provider root even while the original reply remains available', async () => {
      const { ds } = seedIndependent();
      unavailable.add(ROOT);
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail.mock.calls.map(([, id]) => id).slice(0, 2)).toEqual([SOURCE, ROOT]);
      expect(writes).toEqual([]);
      expect(mocks.forkWorker).not.toHaveBeenCalled();
    });

    it('keeps the proposer source frozen while resolving a cross-app identity', async () => {
      const { ds, record } = seedIndependent();
      Object.assign(record.proposer, { requestLarkAppId: 'foreign-app', requestUserUnionId: 'on_proposer' });
      mocks.resolveTargetAppOpenId.mockImplementation(async () => {
        record.messages[0].turnId = 'om_replacement';
        record.messages[0].replyRootId = 'om_unrelated_owner_root';
        unavailable.add(SOURCE);
        return { status: 'resolved', openId: 'ou_target_proposer' };
      });
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.resolveTargetAppOpenId).toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(mocks.getMessageDetail.mock.calls.map(([, id]) => id)).not.toContain('om_replacement');
      expect(mocks.forkWorker).not.toHaveBeenCalled();
    });

    it('rechecks the same source on each transport attempt', async () => {
      const { ds, record } = seedIndependent();
      mocks.sendMessage.mockImplementation(async (...args: any[]) => {
        await args[6].beforeWrite();
        // First provider attempt is rate-limited and produces no confirmed id.
        unavailable.add(SOURCE);
        await args[6].beforeWrite();
        writes.push(args[2]);
        return 'om_top';
      });
      await driveCrossPrincipalInterruptions(ds);
      expect(writes).toEqual([]);
      expect(record).not.toHaveProperty('independentRootMessageId');
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it('retains a confirmed root after source failure and resumes without publishing another', async () => {
      const { ds, record } = seedIndependent();
      mocks.sendMessage.mockImplementation(async (...args: any[]) => {
        await args[6].beforeWrite();
        writes.push(args[2]);
        lookupFailed.add(SOURCE);
        return 'om_top';
      });
      await driveCrossPrincipalInterruptions(ds);
      expect(record).toHaveProperty('independentRootMessageId', 'om_top');
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      lookupFailed.clear();
      record.sourceCheckRetry.retryAt = Date.now() - 1;
      await driveCrossPrincipalInterruptions(ds);
      expect(writes).toHaveLength(1);
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    });

    it('does not stage an executable opening when source fails during bot lookup', async () => {
      const { ds, record } = seedIndependent();
      mocks.getAvailableBots.mockImplementation(async () => { lookupFailed.add(SOURCE); return []; });
      await driveCrossPrincipalInterruptions(ds);
      const child = [...activeSessions.values()].find(item => item !== ds)!;
      expect(child).toBeDefined();
      expect(child.pendingPrompt).toBeUndefined();
      expect(child.session.queuedPrompt).toBeUndefined();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(ds.session.crossPrincipalInterruptions).toEqual([record]);
      lookupFailed.clear();
      record.sourceCheckRetry.retryAt = Date.now() - 1;
      mocks.getAvailableBots.mockResolvedValue([]);
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    });

    it('does not infer the proposer source from the owner turn or its current root', async () => {
      const { ds } = seedIndependent();
      unavailable.add('om_unrelated_owner_root');
      await driveCrossPrincipalInterruptions(ds);
      expect(writes).toHaveLength(1);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      // Public-context/terminal-notice reads may inspect the old thread.
      // Only outbound source checks carry the strict lookup options.
      expect(mocks.getMessageDetail.mock.calls.filter(call => call[2]?.timeoutMs === 10000).map(([, id]) => id))
        .not.toContain('om_unrelated_owner_root');
    });

    it('uses an explicit thread root for a synthetic turn instead of querying an execution id', async () => {
      const { ds, record } = seedIndependent();
      record.messages[0].turnId = 'execution-turn';
      unavailable.add(ROOT);
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail.mock.calls.map(([, id]) => id).filter(id => id !== 'om_unrelated_owner_root')).toEqual([ROOT]);
      expect(writes).toEqual([]);
    });

    it('keeps explicit unthreaded synthetic input separate from a historical reply root', async () => {
      const { ds, record } = seedIndependent();
      record.messages[0].turnId = 'execution-turn';
      record.messages[0].inThread = false;
      unavailable.add(ROOT);
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail.mock.calls.filter(call => call[2]?.timeoutMs === 10000)).toEqual([]);
      expect(writes).toHaveLength(1);
    });

    it('retains a restored request with missing source evidence in stop mode', async () => {
      const { ds, record } = seedIndependent();
      record.messages = [{ turnId: 'execution-turn', text: 'old input', userPrompt: 'old input', createdAt: NOW }] as any;
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(ds.session.crossPrincipalInterruptions).toEqual([record]);
    });

    it.each(['before-resources', 'after-root', 'before-worker'] as const)(
      'closes a blocked request at %s without later replaying its resources', async checkpoint => {
        const { ds, record } = seedIndependent();
        if (checkpoint === 'before-resources') unavailable.add(SOURCE);
        if (checkpoint === 'after-root') mocks.sendMessage.mockImplementation(async (...args: any[]) => {
          await args[6].beforeWrite(); writes.push(args[2]); unavailable.add(SOURCE); return 'om_top';
        });
        if (checkpoint === 'before-worker') mocks.getAvailableBots.mockImplementation(async () => { unavailable.add(SOURCE); return []; });
        await driveCrossPrincipalInterruptions(ds);
        expect(record.phase).toBe('terminal_notice_pending');
        expect(mocks.forkWorker).not.toHaveBeenCalled();
        const rootCount = writes.length;
        const childCount = mocks.createSession.mock.calls.length;
        unavailable.clear();
        await driveCrossPrincipalInterruptions(ds);
        expect(writes).toHaveLength(rootCount);
        expect(mocks.createSession).toHaveBeenCalledTimes(childCount);
        expect(mocks.forkWorker).not.toHaveBeenCalled();
      },
    );
    it('bounds source-check retries across restored records and respects their wake time', async () => {
      const { ds, record } = seedIndependent();
      lookupFailed.add(SOURCE);
      await driveCrossPrincipalInterruptions(ds);
      const checks = mocks.getMessageDetail.mock.calls.length;
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail).toHaveBeenCalledTimes(checks);
      for (let attempt = 2; attempt <= 3; attempt++) {
        ds.session.crossPrincipalInterruptions = JSON.parse(JSON.stringify(ds.session.crossPrincipalInterruptions));
        ds.session.crossPrincipalInterruptions[0].sourceCheckRetry.retryAt = Date.now() - 1;
        await driveCrossPrincipalInterruptions(ds);
      }
      expect(ds.session.crossPrincipalInterruptions ?? []).toEqual([]);
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(JSON.stringify(mocks.replyMessage.mock.calls)).toContain('无法核验');
      expect(record.sourceCheckRetry.attempts).toBe(1);
    });
    it.each(['closed', 'replaced'] as const)('does not revive a %s source after an awaited check', async change => {
      const { ds, record } = seedIndependent();
      mocks.getMessageDetail.mockImplementationOnce(async () => {
        if (change === 'closed') ds.session.status = 'closed';
        else ds.session.crossPrincipalInterruptions = [];
        throw new Error('lookup lost its session');
      });
      await driveCrossPrincipalInterruptions(ds);
      expect(record.sourceCheckRetry).toBeUndefined();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    });

    it('preserves legacy behavior without source lookups', async () => {
      const { ds } = seedIndependent();
      getBot(APP).config.topicUnavailablePolicy = 'legacy';
      unavailable.add(SOURCE);
      await driveCrossPrincipalInterruptions(ds);
      expect(mocks.getMessageDetail.mock.calls.filter(call => call[2]?.timeoutMs === 10000)).toEqual([]);
      expect(writes).toHaveLength(1);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    });
  });

  it('fails a live legacy bot send closed without addressing protocol traffic back to bots', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_thread_xpi_live_legacy_bot';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    getBot(APP).resolvedAllowedUsers.push('ou_proposer_bot');
    ds.worker = { killed: false, send: vi.fn() };
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
    };

    try {
      await handleThreadReply(
        makeBotEventData('om_legacy_bot_send', '旧版本未声明处理方式', anchor),
        makeCtx(anchor, 'om_legacy_bot_send'),
      );
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toBe('');
    expect(repliedText()).not.toContain('[botmux-xpi-control:');
    expect(repliedText()).not.toContain('ou_proposer_bot');
    expect(ds.worker.send).not.toHaveBeenCalled();
  });

  it('consumes a legacy control marker before it can auto-create a third-party session', async () => {
    const marker = '[botmux-xpi-control:v1:terminal:xpi_0123456789abcdef01234567]\n未执行';
    // Make the foreign bot otherwise eligible for ordinary ingress. Without
    // this, the permission gate would reject the mutated control message too,
    // and the test could pass without exercising the early consume branch.
    getBot(APP).resolvedAllowedUsers.push('ou_proposer_bot');

    await handleThreadReply(
      makeBotEventData('om_legacy_control', marker, 'om_unowned_control_root'),
      makeCtx('om_unowned_control_root', 'om_legacy_control'),
    );

    expect(activeSessions.size).toBe(0);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(repliedText()).toBe('');
  });

  it('keeps an approved cross-principal record until the queue-full notice is delivered', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_queue_full', 'seeded') as any;
    const caller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.xpiSharedCwdAdmissionGroupId = 'xpi-admission:owner-queue-full';
    ds.session.xpiSharedCwdAdmissionCoordinatorSessionId = 'missing-coordinator';
    ds.session.xpiSharedCwdQueuedTurns = Array.from({ length: 32 }, (_, index) => ({
      version: 1,
      id: `queued-${index}`,
      turnId: `queued-turn-${index}`,
      caller,
      userPrompt: `queued ${index}`,
      cliInput: { content: `queued ${index}` },
      resume: true,
      createdAt: new Date(index).toISOString(),
      dispatchState: 'queued',
    }));
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_aaaaaaaaaaaaaaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner: caller,
      proposer: {
        ...caller,
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        requestLarkAppId: 'foreign-app-observer',
      },
      phase: 'owner_approved',
      ownerUserPrompt: 'original owner task',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);
    const beforeQueue = structuredClone(ds.session.xpiSharedCwdQueuedTurns);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(repliedText()).toContain('本次未接收也不会执行');
    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(ds.session.xpiSharedCwdQueuedTurns).toEqual(beforeQueue);
  });

  it('retains an approved cross-principal record when its queue-full notice fails', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_notice_retry', 'seeded') as any;
    const caller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.xpiSharedCwdAdmissionGroupId = 'xpi-admission:owner-notice-retry';
    ds.session.xpiSharedCwdAdmissionCoordinatorSessionId = 'missing-coordinator';
    ds.session.xpiSharedCwdQueuedTurns = Array.from({ length: 32 }, (_, index) => ({
      version: 1,
      id: `retry-queued-${index}`,
      turnId: `retry-queued-turn-${index}`,
      caller,
      userPrompt: `queued ${index}`,
      cliInput: { content: `queued ${index}` },
      resume: true,
      createdAt: new Date(index).toISOString(),
      dispatchState: 'queued',
    }));
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_bbbbbbbbbbbbbbbbbbbbbbbb',
      ownerTurnId: 'owner-turn',
      owner: caller,
      proposer: {
        ...caller,
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        requestLarkAppId: 'foreign-app-observer',
      },
      phase: 'owner_approved',
      ownerUserPrompt: 'original owner task',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);
    mocks.replyMessage.mockRejectedValue(new Error('notice transport unavailable'));
    mocks.sendMessage.mockRejectedValue(new Error('notice transport unavailable'));

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions).toEqual([
        expect.objectContaining({
          id: 'xpi_bbbbbbbbbbbbbbbbbbbbbbbb',
          phase: 'terminal_notice_pending',
          terminalNoticeAttempts: 1,
        }),
      ]);
      expect(ds.crossPrincipalWaitTimer).toBeDefined();

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      mocks.replyMessage.mockResolvedValue('om_terminal_recovered');
      mocks.sendMessage.mockResolvedValue('om_terminal_recovered');
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
      expect(ds.session.xpiSharedCwdQueuedTurns).toHaveLength(32);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('retries a persisted terminal notice after daemon restart without replaying the business action', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_thread_terminal_notice_restart';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    const caller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.xpiSharedCwdAdmissionGroupId = 'xpi-admission:terminal-notice-restart';
    ds.session.xpiSharedCwdAdmissionCoordinatorSessionId = 'missing-coordinator';
    ds.session.xpiSharedCwdQueuedTurns = Array.from({ length: 32 }, (_, index) => ({
      version: 1,
      id: `restart-queued-${index}`,
      turnId: `restart-queued-turn-${index}`,
      caller,
      userPrompt: `queued ${index}`,
      cliInput: { content: `queued ${index}` },
      resume: true,
      createdAt: new Date(index).toISOString(),
      dispatchState: 'queued',
    }));
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_terminal_restart_123456',
      ownerTurnId: 'owner-turn',
      owner: caller,
      proposer: {
        ...caller,
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        requestLarkAppId: 'foreign-app-observer',
      },
      phase: 'owner_approved',
      ownerUserPrompt: 'original owner task',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);
    mocks.replyMessage.mockRejectedValue(new Error('notice transport unavailable'));
    mocks.sendMessage.mockRejectedValue(new Error('notice transport unavailable'));

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]).toMatchObject({
        id: 'xpi_terminal_restart_123456',
        phase: 'terminal_notice_pending',
        terminalNoticeAttempts: 1,
      });
      expect(ds.session.xpiSharedCwdQueuedTurns).toHaveLength(32);
      const persisted = structuredClone(ds.session);

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      activeSessions.clear();
      vi.clearAllMocks();
      mocks.replyMessage.mockResolvedValue('om_terminal_recovered_after_restart');
      mocks.sendMessage.mockResolvedValue('om_terminal_recovered_after_restart');
      const workerSend = vi.fn();
      const restartedDs = {
        ...ds,
        worker: { killed: false, send: workerSend },
        session: persisted,
        crossPrincipalInterruptionDriving: false,
        crossPrincipalWaitTimer: undefined,
      } as any;

      await restoreSessionsAndScheduleStartupRecovery({
        larkAppId: APP,
        restoreSessions: async () => {
          activeSessions.set(sessionKey(anchor, APP), restartedDs);
          return [];
        },
        markSessionsRestored: () => {},
        driveRestoredXpiGroup: () => {},
      });

      await vi.waitFor(() => {
        expect(restartedDs.session.crossPrincipalInterruptions).toBeUndefined();
      });
      expect(restartedDs.session.xpiSharedCwdQueuedTurns).toHaveLength(32);
      expect(workerSend).not.toHaveBeenCalled();
      expect(repliedText()).toContain('建议已确认，但共享目录等待队列已满');
    } finally {
      activeSessions.clear();
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('replays the original owner task with the approved suggestion under the owner identity', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_replay', 'seeded') as any;
    const workerSend = vi.fn();
    ds.worker = { killed: false, send: workerSend };
    const owner = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_replayaaaaaaaaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner,
      ownerUserPrompt: '生成发布说明并校验链接',
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: '补充回滚步骤',
        userPrompt: '补充回滚步骤',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(workerSend).toHaveBeenCalledTimes(1);
    const sent = workerSend.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      type: 'message',
      turnId: 'xpi_replayaaaaaaaaaaaaaaaaaa:approved',
      atMostOnce: true,
      trustedCaller: owner,
    });
    expect(sent.content).toContain('生成发布说明并校验链接');
    expect(sent.content).toContain('补充回滚步骤');
    expect(sent.content).toContain('请重新执行原任务');
    expect(sent.content).not.toContain('ou_foreign_proposer');
    expect(ds.lastUserPrompt).toContain('生成发布说明并校验链接');
    expect(ds.lastUserPrompt).toContain('补充回滚步骤');
    expect(ds.activeInteractiveTurn).toMatchObject({
      turnId: 'xpi_replayaaaaaaaaaaaaaaaaaa:approved',
      caller: owner,
    });
    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toContain('正在以你的身份重新执行原任务');
    expect(repliedText()).toContain('你的建议已获确认');
  });

  it('wakes an approved T1 suggestion when later owner turn T2 completes', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_replay_after_t2', 'seeded') as any;
    const workerSend = vi.fn();
    ds.worker = { killed: false, send: workerSend };
    const owner = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn-t2',
      caller: owner,
      userPrompt: 'T2 task',
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_replay_after_t2aaaaaaaaa',
      ownerTurnId: 'owner-turn-t1',
      owner,
      ownerUserPrompt: 'T1 task',
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(workerSend).not.toHaveBeenCalled();
      expect(ds.session.crossPrincipalInterruptions).toHaveLength(1);
      expect(completedTurnHasCrossPrincipalFollower(ds, {
        turnId: 'owner-turn-t2',
        status: 'completed',
      })).toBe(true);

      ds.activeInteractiveTurn = undefined;
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(workerSend).toHaveBeenCalledTimes(1);
    expect(workerSend.mock.calls[0]?.[0]).toMatchObject({
      type: 'message',
      turnId: 'xpi_replay_after_t2aaaaaaaaa:approved',
      trustedCaller: owner,
    });
    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
  });

  it('fails closed when an approved legacy record lacks the original owner prompt', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_replay_missing', 'seeded') as any;
    const workerSend = vi.fn();
    ds.worker = { killed: false, send: workerSend };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_missingaaaaaaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner: {
        requestLarkAppId: APP,
        requestUserOpenId: OWNER,
        requestUserUnionId: 'on_owner',
        senderType: 'user' as const,
      },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(workerSend).not.toHaveBeenCalled();
    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toContain('无法恢复原任务内容');
  });

  it('retains and schedules an approved replay when worker delivery is temporarily unavailable', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_replay_retry', 'seeded') as any;
    ds.worker = { killed: false, send: vi.fn(() => { throw new Error('ipc unavailable'); }) };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_retryaaaaaaaaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner: {
        requestLarkAppId: APP,
        requestUserOpenId: OWNER,
        requestUserUnionId: 'on_owner',
        senderType: 'user' as const,
      },
      ownerUserPrompt: 'original owner task',
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions).toEqual([
        expect.objectContaining({ id: 'xpi_retryaaaaaaaaaaaaaaaaaa', phase: 'owner_approved' }),
      ]);
      expect(ds.crossPrincipalWaitTimer).toBeDefined();
      expect(repliedText()).toContain('暂未成功启动');
      expect(ds.activeInteractiveTurn).toBeUndefined();
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('enqueues an approved grouped replay once when its cold fork is marginally deferred', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_thread_owner_replay_marginal', 'seeded') as any;
    // Active, lease-free coordinator row so the cold-fork busy precheck passes
    // and dispatch reaches the fork boundary.
    const coordinator = {
      sessionId: 'sess-xpi-coord-marginal',
      chatId: 'oc_coord_marginal',
      rootMessageId: 'om_coord_marginal',
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:marginal-replay',
      xpiSharedCwdAdmissionCoordinatorSessionId: 'sess-xpi-coord-marginal',
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    Object.assign(ds.session, {
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:marginal-replay',
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinator.sessionId,
    });
    mocks.sessions.set(ds.session.sessionId, ds.session);
    const owner = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_marginalaaaaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner,
      ownerUserPrompt: 'original owner task',
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    // Marginal admission: the fork is accepted synchronously, but the group
    // slot closure never fires (it only runs on the asynchronous re-entry).
    mocks.forkWorker.mockImplementationOnce((_ds: any, _input: any, _turn: any, forkOpts: any) => {
      forkOpts.marginalReclaimScheduled = true;
      return true;
    });

    await driveCrossPrincipalInterruptions(ds);

    // Asserted immediately after the synchronous dispatch leg: the turn must be
    // durably queued and the record removed without waiting for any owner-wait
    // timer (asserting only after a timer advance would also pass on the old
    // retry-and-redrive behaviour).
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(ds.session.xpiSharedCwdQueuedTurns).toEqual([
      expect.objectContaining({
        turnId: 'xpi_marginalaaaaaaaaaaaaaa:approved',
        dispatchState: 'queued',
      }),
    ]);
    expect(ds.activeInteractiveTurn).toBeUndefined();
    if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
    else process.env.BOTMUX_XPI_ENABLED = previousXpi;
  });

  it('keeps the owner-wait retry when a grouped cold fork is hard-blocked rather than marginal', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    vi.useFakeTimers();
    const ds = seedThreadSession('om_thread_owner_replay_hard', 'seeded') as any;
    const coordinator = {
      sessionId: 'sess-xpi-coord-hard',
      chatId: 'oc_coord_hard',
      rootMessageId: 'om_coord_hard',
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:hard-replay',
      xpiSharedCwdAdmissionCoordinatorSessionId: 'sess-xpi-coord-hard',
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    Object.assign(ds.session, {
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:hard-replay',
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinator.sessionId,
    });
    mocks.sessions.set(ds.session.sessionId, ds.session);
    const owner = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner',
      senderType: 'user' as const,
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_hardblockaaaaaaaaaaa',
      ownerTurnId: 'owner-turn',
      owner,
      ownerUserPrompt: 'original owner task',
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_proposer',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'owner_approved',
      messages: [{
        turnId: 'proposer-turn',
        text: 'approved advice',
        userPrompt: 'approved advice',
        createdAt: NOW,
      }],
    }];
    // Synchronous refusal with the same boolean shape as marginal (hard memory
    // block / retirement fence): accepted=true, closure unfired, but NO
    // marginalReclaimScheduled out-flag. No re-entry is coming.
    mocks.forkWorker
      .mockImplementationOnce(() => true)
      .mockImplementation(() => true);

    try {
      await driveCrossPrincipalInterruptions(ds);

      // The record is retained and nothing is parked in the lease journal; the
      // owner-wait timer owns the retry.
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      expect(ds.session.crossPrincipalInterruptions?.map((r: any) => r.id))
        .toEqual(['xpi_hardblockaaaaaaaaaaa']);
      expect(ds.session.xpiSharedCwdQueuedTurns ?? []).toEqual([]);
      expect(ds.crossPrincipalWaitTimer).toBeTruthy();

      await vi.advanceTimersByTimeAsync(5_000);

      // The retained record re-drove and forked a second time, still without
      // journaling the turn (a third owner-wait is now pending).
      expect(mocks.forkWorker).toHaveBeenCalledTimes(2);
      expect(ds.session.crossPrincipalInterruptions?.map((r: any) => r.id))
        .toEqual(['xpi_hardblockaaaaaaaaaaa']);
      expect(ds.session.xpiSharedCwdQueuedTurns ?? []).toEqual([]);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      vi.useRealTimers();
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('persists a grouped opening into the leased queue when its cold fork is marginally deferred', async () => {
    const ds = seedThreadSession('om_thread_group_opening_marginal', 'seeded') as any;
    const coordinator = {
      sessionId: 'sess-xpi-coord-opening',
      chatId: 'oc_coord_opening',
      rootMessageId: 'om_coord_opening',
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:marginal-opening',
      xpiSharedCwdAdmissionCoordinatorSessionId: 'sess-xpi-coord-opening',
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    Object.assign(ds.session, {
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:marginal-opening',
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinator.sessionId,
    });
    mocks.sessions.set(ds.session.sessionId, ds.session);
    ds.pendingPrompt = 'grouped opening task';
    ds.pendingTurnId = 'om_group_opening';
    const trustedCaller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      senderType: 'user' as const,
    };
    // Marginal admission: synchronous fork accepted without firing the group
    // slot closure.
    mocks.forkWorker.mockImplementationOnce((_ds: any, _input: any, _turn: any, forkOpts: any) => {
      forkOpts.marginalReclaimScheduled = true;
      return true;
    });

    const started = forkReservedInitialSession(ds, [], trustedCaller);

    expect(started).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.xpiSharedCwdQueuedTurns).toEqual([
      expect.objectContaining({ turnId: 'om_group_opening', dispatchState: 'queued' }),
    ]);
    expect(ds.pendingTurnId).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
  });

  it('retains a grouped opening buffers when its cold fork is synchronously refused outside marginal', () => {
    const ds = seedThreadSession('om_thread_group_opening_hard', 'seeded') as any;
    const coordinator = {
      sessionId: 'sess-xpi-coord-opening-hard',
      chatId: 'oc_coord_opening_hard',
      rootMessageId: 'om_coord_opening_hard',
      title: 'coordinator',
      status: 'active' as const,
      createdAt: NOW,
      chatType: 'group' as const,
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:hard-opening',
      xpiSharedCwdAdmissionCoordinatorSessionId: 'sess-xpi-coord-opening-hard',
    };
    mocks.sessions.set(coordinator.sessionId, coordinator);
    Object.assign(ds.session, {
      larkAppId: APP,
      xpiSharedCwdAdmissionGroupId: 'xpi:hard-opening',
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinator.sessionId,
    });
    mocks.sessions.set(ds.session.sessionId, ds.session);
    ds.pendingPrompt = 'grouped opening task';
    ds.pendingTurnId = 'om_group_opening_hard';
    const trustedCaller = {
      requestLarkAppId: APP,
      requestUserOpenId: OWNER,
      senderType: 'user' as const,
    };
    // Hard refusal with the marginal boolean shape but no marginal out-flag.
    mocks.forkWorker.mockImplementationOnce(() => true);

    const started = forkReservedInitialSession(ds, [], trustedCaller);

    expect(started).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    // Nothing is parked in the journal; the opening buffers stay for the
    // existing inbound/release retry paths.
    expect(ds.session.xpiSharedCwdQueuedTurns ?? []).toEqual([]);
    expect(ds.pendingTurnId).toBe('om_group_opening_hard');
    expect(ds.pendingPrompt).toBe('grouped opening task');
  });
});

describe('XPI cross-app human classification identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.sessions.clear();
    activeSessions.clear();
    mocks.resolveTargetAppOpenId.mockImplementation(async (_appId: string, unionId: string) => ({
      status: 'resolved' as const,
      openId: `ou_target_${unionId.slice(3)}`,
    }));
    setCardDispatcher(createLarkAskCardDispatcher({
      replyMessage: mocks.replyMessage,
      sendMessage: mocks.sendMessage,
    getMessageDetail: mocks.getMessageDetail,
      updateMessage: vi.fn(async () => undefined),
    }));
    setCanTalkChecker(() => true);
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
    });
    bot.resolvedAllowedUsers = [OWNER, 'ou_target_proposer'];
  });

  it('resolves union_id in the receiving app and never reuses the source-app open_id', async () => {
    const ds = seedThreadSession('om_xpi_cross_app_identity', 'seeded');
    const result = await resolveXpiHumanOpenId(ds, {
      requestUserOpenId: 'ou_foreign_source_app',
      requestUserUnionId: 'on_proposer',
      requestLarkAppId: 'foreign-app-observer',
      senderType: 'user',
    }, 'proposer');

    expect(result).toEqual({
      status: 'resolved',
      openId: 'ou_target_proposer',
      source: 'resolved_from_union',
    });
    expect(mocks.resolveTargetAppOpenId).toHaveBeenCalledWith(APP, 'on_proposer');
  });

  it('fails closed when a proposer has only a source-app open_id', async () => {
    const ds = seedThreadSession('om_xpi_reject_foreign_open_id', 'seeded');
    await expect(resolveXpiHumanOpenId(ds, {
      requestUserOpenId: 'ou_foreign_source_app',
      requestLarkAppId: 'foreign-app-observer',
      senderType: 'user',
    }, 'proposer')).resolves.toEqual({ status: 'rejected_source_app_open_id' });
    expect(mocks.resolveTargetAppOpenId).not.toHaveBeenCalled();
  });

  it('accepts an open_id captured by this exact app without a contact lookup', async () => {
    // Same-app events (with or without a union_id stamp, and even when the
    // contact API would refuse the user) already carry a target-app open_id;
    // no conversion or owner-only fallback is needed.
    mocks.resolveTargetAppOpenId.mockResolvedValue({ status: 'definitive' });
    const ds = seedThreadSession('om_xpi_owner_target_fallback', 'seeded');
    await expect(resolveXpiHumanOpenId(ds, {
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner_hidden_from_contact',
      requestLarkAppId: APP,
      senderType: 'user',
    }, 'owner')).resolves.toEqual({
      status: 'resolved',
      openId: OWNER,
      source: 'target_app_same_app',
    });
    expect(mocks.resolveTargetAppOpenId).not.toHaveBeenCalled();
  });

  it('falls back to the owner open_id only for a cross-app-captured active owner', async () => {
    mocks.resolveTargetAppOpenId.mockResolvedValue({ status: 'definitive' });
    const ds = seedThreadSession('om_xpi_owner_cross_app_fallback', 'seeded');
    await expect(resolveXpiHumanOpenId(ds, {
      requestUserOpenId: OWNER,
      requestUserUnionId: 'on_owner_hidden_from_contact',
      requestLarkAppId: 'other-app',
      senderType: 'user',
    }, 'owner')).resolves.toEqual({
      status: 'resolved',
      openId: OWNER,
      source: 'target_app_owner',
    });
  });

  it('keeps a staged human message across bounded transient identity lookup retries', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    mocks.resolveTargetAppOpenId.mockResolvedValue({ status: 'transient' });
    const ds = seedThreadSession('om_xpi_transient_identity_retry', 'seeded') as any;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_transient_identity_1234',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'om_transient_identity_message',
        text: '作为建议',
        userPrompt: '作为建议',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions).toEqual([
        expect.objectContaining({
          id: 'xpi_transient_identity_1234',
          identityResolutionRetry: { role: 'proposer', attempts: 1 },
        }),
      ]);
      expect(ds.crossPrincipalWaitTimer).toBeDefined();

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]?.identityResolutionRetry)
        .toEqual({ role: 'proposer', attempts: 2 });

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]).toMatchObject({
        phase: 'terminal_notice_pending',
        terminalNoticeAttempts: 1,
      });

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]?.terminalNoticeAttempts).toBe(2);

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
      expect(mocks.resolveTargetAppOpenId).toHaveBeenCalledTimes(6);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('binds the classification card to the target-app open_id and accepts that user click', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_xpi_cross_app_card';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_cross_app_card_12345678',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'om_cross_app_message',
        text: '作为建议',
        userPrompt: '作为建议',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      const driving = driveCrossPrincipalInterruptions(ds);
      await vi.waitFor(() => {
        expect(findPendingAskByAnchor({ larkAppId: APP, chatId: CHAT, anchor })).toBeDefined();
      });
      const ask = findPendingAskByAnchor({ larkAppId: APP, chatId: CHAT, anchor })!;
      expect(ask.answererOpenId).toBe('ou_target_proposer');
      expect(JSON.stringify(mocks.replyMessage.mock.calls)).not.toContain('ou_foreign_source_app');
      expect(tryResolveAsk({
        askId: ask.askId,
        nonce: ask.nonce,
        selected: 'suggestion',
        by: 'ou_target_proposer',
      })).toBe('accepted');
      await driving;
      expect(ds.session.crossPrincipalInterruptions).toEqual([
        expect.objectContaining({ phase: 'awaiting_owner' }),
      ]);
      // The proposer notice is sent in the background after the queue is saved;
      // awaiting the driver only guarantees the state transition has completed.
      await vi.waitFor(() => {
        expect(repliedText()).toContain('建议已暂存，将在当前任务结束后由原任务发起人确认。');
      });
      expect(repliedText()).not.toContain('消息已暂存，不会打断当前任务。');
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('offers only an independent task when the active owner is a bot', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const anchor = 'om_xpi_bot_owner_human_card';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.activeInteractiveTurn = {
      turnId: 'owner-bot-turn',
      caller: { requestLarkAppId: 'owner-bot-app', requestUserOpenId: 'ou_owner_bot', senderType: 'bot' as const },
    };
    ds.worker = { killed: false, send: vi.fn() };
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_bot_owner_card_123456789',
      ownerTurnId: 'owner-bot-turn',
      owner: { requestLarkAppId: 'owner-bot-app', requestUserOpenId: 'ou_owner_bot', senderType: 'bot' as const },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_proposer',
        senderType: 'user' as const,
      },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'om_bot_owner_human_message',
        text: '请帮忙处理',
        userPrompt: '请帮忙处理',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      const driving = driveCrossPrincipalInterruptions(ds);
      await vi.waitFor(() => {
        expect(findPendingAskByAnchor({ larkAppId: APP, chatId: CHAT, anchor })).toBeDefined();
      });
      const ask = findPendingAskByAnchor({ larkAppId: APP, chatId: CHAT, anchor })!;
      expect(ask.questions[0]?.prompt).toContain('当前任务由机器人发起');
      expect(ask.questions[0]?.options).toEqual([
        { key: 'independent', label: '另开任务' },
      ]);
      expect(tryResolveAsk({
        askId: ask.askId,
        nonce: ask.nonce,
        selected: 'suggestion',
        by: 'ou_target_proposer',
      })).toBe('stale');
      expect(tryResolveAsk({
        askId: ask.askId,
        nonce: ask.nonce,
        selected: 'independent',
        by: 'ou_target_proposer',
      })).toBe('accepted');
      await driving;
      expect(ds.session.crossPrincipalInterruptions?.[0]?.phase)
        .toMatch(/preparing_independent|independent_queued/);
      expect(repliedText()).not.toContain('--as');
      expect(repliedText()).not.toContain('requestLarkAppId');
      expect(repliedText()).not.toContain('turnId');
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('fails closed with human guidance when the target app cannot resolve the proposer', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    mocks.resolveTargetAppOpenId.mockResolvedValue({ status: 'definitive' });
    const ds = seedThreadSession('om_xpi_cross_app_unresolvable', 'seeded') as any;
    ds.activeInteractiveTurn = {
      turnId: 'owner-turn',
      caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
    };
    ds.session.crossPrincipalInterruptions = [{
      version: 1,
      id: 'xpi_cross_app_missing_123456',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_unresolvable',
        senderType: 'user' as const,
      },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'om_cross_app_unresolvable',
        text: 'human message',
        userPrompt: 'human message',
        createdAt: NOW,
      }],
    }];
    mocks.sessions.set(ds.session.sessionId, ds.session);

    try {
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]).toMatchObject({
        phase: 'terminal_notice_pending',
        terminalNoticeAttempts: 1,
      });
      expect(ds.crossPrincipalWaitTimer).toBeDefined();

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
      expect(ds.session.crossPrincipalInterruptions?.[0]?.terminalNoticeAttempts).toBe(2);

      clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      await driveCrossPrincipalInterruptions(ds);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      ds.crossPrincipalWaitTimer = undefined;
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }

    expect(ds.session.crossPrincipalInterruptions).toBeUndefined();
    expect(repliedText()).toBe('');
    expect(ds.session.crossPrincipalInterruptionDeliveryAudits?.at(-1)).toMatchObject({
      event: 'delivery_exhausted',
      reason: 'terminal notice outer retry exhausted; closing on audit plane',
    });
    expect(repliedText()).not.toContain('ou_foreign_source_app');
    expect(repliedText()).not.toContain('--as');
  });
});

describe('XPI human terminal alert delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.sessions.clear();
    activeSessions.clear();
    mocks.resolveTargetAppOpenId.mockImplementation(async (_appId: string, unionId: string) => ({
      status: 'resolved' as const,
      openId: `ou_target_${unionId.slice(3)}`,
    }));
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
    });
    bot.resolvedAllowedUsers = [OWNER];
  });

  function seedAlertRecord(ds: DaemonSession): any {
    return {
      version: 1,
      id: 'xpi_alert_test_123456789012',
      ownerTurnId: 'owner-turn',
      owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' },
      proposer: {
        requestLarkAppId: 'proposer-app',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_human_proposer',
        senderType: 'user',
      },
      phase: 'awaiting_classification',
      messages: [{
        turnId: 'turn-with-secret',
        text: 'secret-original-body-should-not-leak',
        userPrompt: 'secret-original-body-should-not-leak',
        createdAt: NOW,
      }],
    };
  }

  it('does not send XPI outcomes for an already closed session', async () => {
    const ds = seedThreadSession('om_alert_closed', 'seeded');
    ds.session.status = 'closed';

    await expect(notifyCrossPrincipalTerminal(ds, seedAlertRecord(ds), '未选择处理方式')).resolves.toBe(false);

    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.resolveTargetAppOpenId).not.toHaveBeenCalled();
  });

  it('stops an XPI outcome when the session closes during identity resolution', async () => {
    const ds = seedThreadSession('om_alert_close_lookup', 'seeded');
    let resolveIdentity!: (result: { status: 'resolved'; openId: string }) => void;
    mocks.resolveTargetAppOpenId.mockImplementationOnce(() => new Promise(resolve => { resolveIdentity = resolve; }));
    const sending = notifyCrossPrincipalTerminal(ds, seedAlertRecord(ds), '未选择处理方式');
    expect(mocks.resolveTargetAppOpenId).toHaveBeenCalledOnce();

    ds.session.status = 'closed';
    resolveIdentity({ status: 'resolved', openId: 'ou_target_proposer' });

    await expect(sending).resolves.toBe(false);
    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('stops XPI transport retries when the session closes during retry backoff', async () => {
    vi.useFakeTimers();
    const ds = seedThreadSession('om_alert_close_retry', 'seeded');
    mocks.replyMessage.mockRejectedValueOnce(new Error('temporary failure'));
    try {
      const sending = notifyCrossPrincipalTerminal(ds, seedAlertRecord(ds), '未选择处理方式');
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      ds.session.status = 'closed';

      await vi.advanceTimersByTimeAsync(1_500);
      await expect(sending).resolves.toBe(false);

      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      expect(mocks.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reschedule or persist an XPI terminal cycle after close during delivery', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const ds = seedThreadSession('om_alert_close_cycle', 'seeded');
    const record = seedAlertRecord(ds);
    record.phase = 'terminal_notice_pending';
    record.terminalNoticeText = '未选择处理方式';
    ds.session.crossPrincipalInterruptions = [record];
    mocks.sessions.set(ds.session.sessionId, ds.session);
    mocks.replyMessage.mockImplementationOnce(async () => {
      ds.session.status = 'closed';
      ds.session.crossPrincipalInterruptions = undefined;
      mocks.updateSession.mockClear();
      throw new Error('delivery interrupted by close');
    });
    try {
      await driveCrossPrincipalInterruptions(ds);

      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      expect(mocks.updateSession).not.toHaveBeenCalled();
      expect(ds.crossPrincipalWaitTimer).toBeUndefined();
      expect(ds.crossPrincipalInterruptionDriving).toBe(false);
    } finally {
      if (ds.crossPrincipalWaitTimer) clearTimeout(ds.crossPrincipalWaitTimer);
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('records delivery_failed for three failures and then delivery_exhausted', async () => {
    const ds = seedThreadSession('om_alert_retry', 'seeded');
    const record = seedAlertRecord(ds);
    mocks.replyMessage.mockRejectedValue(new Error('alert transport down'));
    mocks.sendMessage.mockRejectedValue(new Error('alert transport down'));

    await expect(notifyCrossPrincipalTerminal(ds, record, '未选择处理方式')).resolves.toBe(false);

    expect(ds.session.crossPrincipalInterruptionDeliveryAudits?.map((item: any) => item.event))
      .toEqual(['delivery_failed', 'delivery_failed', 'delivery_failed', 'delivery_exhausted']);
    expect(repliedText()).not.toContain('secret-original-body-should-not-leak');
  });

  it('records recovery on the second attempt and does not exhaust', async () => {
    const ds = seedThreadSession('om_alert_recover', 'seeded');
    const record = seedAlertRecord(ds);
    mocks.replyMessage
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce('om_recovered');

    await expect(notifyCrossPrincipalTerminal(ds, record, '未选择处理方式')).resolves.toBe(true);

    expect(ds.session.crossPrincipalInterruptionDeliveryAudits?.map((item: any) => item.event))
      .toEqual(['delivery_failed', 'delivery_recovered']);
    expect(ds.session.crossPrincipalInterruptionDeliveryAudits?.some((item: any) => item.event === 'delivery_exhausted')).toBe(false);
    expect(repliedText()).toContain('你未选择处理方式，该消息未执行。请重新发送。');
    expect(repliedText()).not.toContain('接收应用');
    expect(repliedText()).not.toContain('发送者类型');
    expect(repliedText()).not.toContain('--as');
    expect(repliedText()).not.toContain('generic terminal reason');
  });

  it('uses target-app identity and human guidance without bot --as instructions', async () => {
    const ds = seedThreadSession('om_alert_cross_app_human', 'seeded');
    const record = {
      ...seedAlertRecord(ds),
      proposer: {
        requestLarkAppId: 'foreign-app-observer',
        requestUserOpenId: 'ou_foreign_source_app',
        requestUserUnionId: 'on_human_proposer',
        senderType: 'user',
      },
      messages: [{
        turnId: 'om_x100b65fde2fa2cb0c224fa8cbfcb084',
        text: 'secret-original-body-should-not-leak',
        userPrompt: 'secret-original-body-should-not-leak',
        createdAt: NOW,
      }],
    };

    await expect(notifyCrossPrincipalTerminal(ds, record as any, '未选择处理方式')).resolves.toBe(true);

    expect(repliedText()).toContain('<at id=ou_target_human_proposer></at>');
    expect(repliedText()).toContain('你未选择处理方式，该消息未执行。请重新发送。');
    expect(repliedText()).not.toContain('ou_foreign_source_app');
    expect(repliedText()).not.toContain('--as');
    expect(repliedText()).not.toContain('发送者类型');
    expect(repliedText()).not.toContain('接收应用');
    expect(repliedText()).not.toContain('turnId');
    expect(repliedText()).not.toContain('4fa8cbfcb084');
    expect(repliedText()).not.toContain('secret-original-body-should-not-leak');
  });

  it('fails closed outside a group/topic and records the route reason without sending', async () => {
    const ds = seedThreadSession('om_alert_private', 'seeded');
    ds.chatType = 'p2p';
    const record = seedAlertRecord(ds);

    await expect(notifyCrossPrincipalTerminal(ds, record, 'generic terminal reason')).resolves.toBe(false);

    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(ds.session.crossPrincipalInterruptionDeliveryAudits?.map((item: any) => item.reason))
      .toEqual(['alert route is not a group/topic', 'alert route is not a group/topic']);
  });
});

/** 让匹配 predicate 的回复失败，其余照常成功（模拟 Lark 瞬时发送故障只打中某一条）。 */
function failRepliesMatching(predicate: (content: string) => boolean, message: string): void {
  mocks.replyMessage.mockImplementation(async (...args: any[]) => {
    if (predicate(String(args[2] ?? ''))) throw new Error(message);
    return 'om_reply';
  });
  mocks.sendMessage.mockImplementation(async (...args: any[]) => {
    if (predicate(String(args[2] ?? ''))) throw new Error(message);
    return 'om_top';
  });
}

describe('durable admission then failing status reply → no resend advice (PR #846 review)', () => {
  const resendNotice = () => tr('daemon.ordinary_ingress_failed', undefined, localeForBot(APP));
  const admittedNotice = () => tr('daemon.ordinary_ingress_admitted_reply_failed', undefined, localeForBot(APP));
  // 这些用例里的 pendingRepo 会话从没发过选仓卡（repoCardMessageId 缺席），daemon 的待选仓
  // 回复走不指卡片的那条文案；有卡时才是 daemon.choose_repo_first。
  const chooseRepoNotice = () => tr('daemon.choose_repo_no_card', undefined, localeForBot(APP));

  beforeEach(() => {
    vi.clearAllMocks();
    mkdirSync(mocks.dataDir, { recursive: true });
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.getChatMode.mockResolvedValue('group');
    mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
    mocks.sessions.clear();
    messageAckRegistry.clear();
    mocks.forkWorker.mockImplementation((ds: any) => {
      ds.worker = { killed: false, send: vi.fn() };
    });
    mocks.scanMultipleProjects.mockReturnValue([]);
    mocks.getAvailableBots.mockResolvedValue([]);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    activeSessions.clear();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      topicStartConfirm: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
  });

  it('pending-repo follower admitted to the durable tail: failing status reply keeps exactly one tail entry and never advises a resend', async () => {
    const anchor = 'om_thread_pending_repo_1';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.pendingRepo = true;
    ds.pendingPrompt = 'durable opening';
    ds.pendingTurnId = 'om_opening_turn';
    failRepliesMatching(c => c.includes(chooseRepoNotice()), 'lark transient send failure');

    await expect(
      handleThreadReply(makeEventData('om_msg_pr1', 'follow-up work', anchor), makeCtx(anchor, 'om_msg_pr1')),
    ).rejects.toThrow('lark transient send failure');

    expect(repliedText()).not.toContain(resendNotice());
    expect(repliedText()).toContain(admittedNotice());
    expect(ds.session.queuedActivationTail?.length ?? 0).toBe(1);
  });

  it('pending-repo opening staged durably: failing status reply never advises a resend', async () => {
    const anchor = 'om_thread_pending_repo_2';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.pendingRepo = true;
    ds.pendingPrompt = '';
    failRepliesMatching(c => c.includes(chooseRepoNotice()), 'lark transient send failure');

    await expect(
      handleThreadReply(makeEventData('om_msg_pr2', 'becomes the opening', anchor), makeCtx(anchor, 'om_msg_pr2')),
    ).rejects.toThrow('lark transient send failure');

    expect(repliedText()).not.toContain(resendNotice());
    expect(repliedText()).toContain(admittedNotice());
    expect(ds.session.pendingRepoSetup?.turnId).toBe('om_msg_pr2');
  });

  it('a failing startup form keeps the opening staged without forking or asking for a resend', async () => {
    const anchor = 'om_msg_nt_admitted';
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    failRepliesMatching(() => false, 'unused');
    mocks.replyMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_reply';
    });
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_top';
    });

    await handleNewTopic(makeEventData(anchor, 'start a durable task'), makeCtx(anchor, anchor));

    const ds: any = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.session.pendingRepoSetup).toMatchObject({ requiresConfirmation: true, turnId: anchor });
    expect(ds?.repoCardMessageId).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(repliedText()).not.toContain(resendNotice());
    expect(repliedText()).not.toContain(chooseRepoNotice());
    expect(readFileSync(`${mocks.dataDir}/queues/${anchor}.jsonl`, 'utf-8').split('\n').filter(Boolean)).toHaveLength(1);

    mocks.replyMessage.mockResolvedValue('om_reopened_startup');
    const repoMessageId = 'om_reopen_form';
    await handleThreadReply(makeEventData(repoMessageId, '/repo', anchor), makeCtx(anchor, repoMessageId));
    expect(ds.repoCardMessageId).toBe('om_reopened_startup');
    expect(ds.pendingRepo).toBe(true);
    const restartMessageId = 'om_restart_unconfirmed';
    await handleThreadReply(makeEventData(restartMessageId, '/restart', anchor), makeCtx(anchor, restartMessageId));
    expect(ds.repoCardMessageId).toBe('om_reopened_startup');
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('lets only the talk-only topic owner reopen a failed startup form with /repo', async () => {
    const bot = getBot(APP);
    bot.config.allowedUsers = ['ou_admin'];
    bot.resolvedAllowedUsers = ['ou_admin'];
    bot.config.p2pOpen = true;
    const anchor = 'om_talk_only_startup';
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    mocks.replyMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_reply';
    });
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_top';
    });
    await handleNewTopic(makeEventData(anchor, 'start as talk only'), { ...makeCtx(anchor, anchor), chatType: 'p2p' as const });
    const ds: any = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(ds?.repoCardMessageId).toBeUndefined();

    mocks.replyMessage.mockResolvedValue('om_reopened_startup');
    await handleThreadReply(makeEventData('om_talk_only_reopen', '/repo', anchor), { ...makeCtx(anchor, 'om_talk_only_reopen'), chatType: 'p2p' as const });
    expect(repliedText()).not.toContain(tr('daemon.cmd_allowed_users_only', { cmd: '/repo' }, localeForBot(APP)));
    expect(ds.repoCardMessageId).toBe('om_reopened_startup');

    const other = makeEventData('om_talk_only_other', '/repo', anchor);
    other.sender.sender_id.open_id = 'ou_other_talk_only';
    await handleThreadReply(other, { ...makeCtx(anchor, 'om_talk_only_other'), chatType: 'p2p' as const });
    expect(mocks.replyMessage.mock.calls.at(-1)?.[2]).toBe(tr('daemon.cmd_allowed_users_only', { cmd: '/repo' }, localeForBot(APP)));
    expect(ds.repoCardMessageId).toBe('om_reopened_startup');

    await handleThreadReply(makeEventData('om_talk_only_restart', '/restart', anchor), { ...makeCtx(anchor, 'om_talk_only_restart'), chatType: 'p2p' as const });
    expect(mocks.replyMessage.mock.calls.at(-1)?.[2]).toBe(tr('daemon.cmd_allowed_users_only', { cmd: '/restart' }, localeForBot(APP)));
    expect(ds.repoCardMessageId).toBe('om_reopened_startup');
  });

  it.each([
    ['ordinary message', 'start in the empty workspace', false],
    ['bare /t', '/t', false],
    ['initial passthrough command', '/goal ship the fix', false],
    ['first reply', 'open from a reply', true],
  ] as const)('offers model confirmation for an empty workspace from %s', async (kind, content, reply) => {
    const bot = getBot(APP);
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    const anchor = 'om_empty_workspace';
    const messageId = reply ? 'om_empty_workspace_reply' : anchor;
    const event = makeEventData(messageId, content, reply ? anchor : undefined);
    const ctx = makeCtx(anchor, messageId);
    await (reply ? handleThreadReply(event, ctx) : handleNewTopic(event, ctx));

    const ds = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.session.pendingRepoSetup).toMatchObject({ requiresConfirmation: true, turnId: messageId });
    if (kind === 'initial passthrough command') expect(ds?.session.pendingRepoSetup?.rawInput).toBe(content);
    expect(ds?.repoCardMessageId).toBeTruthy();
    expect(mocks.forkWorker).not.toHaveBeenCalled();

    const calls: unknown[][] = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls];
    const card = calls.find(call => call[3] === 'interactive');
    expect(card).toBeDefined();
    const elements = JSON.parse(String(card?.[2])).body.elements[0].elements;
    expect(elements).toContainEqual(expect.objectContaining({
      tag: 'div', text: { tag: 'plain_text', content: expect.stringContaining(truncateUtf8Bytes(mocks.dataDir, 100)) },
    }));
    expect(elements).toContainEqual(expect.objectContaining({ name: 'topic_start_model', tag: 'select_static' }));
    const names = elements.map((element: { name?: string }) => element.name);
    expect(names).not.toContain('topic_start_repo');
    expect(names).not.toContain('topic_start_worktree_repos');

    const submit = elements.find((element: { name?: string }) => element.name === 'topic_start_submit');
    expect(submit?.action_type).toBe('form_submit');
    const cardEvent = {
      operator: { open_id: OWNER },
      action: { value: submit.value, form_value: { topic_start_model: 'choose-me' } },
      context: { open_message_id: ds?.repoCardMessageId },
    };
    mocks.forkWorker.mockImplementationOnce(runtime => {
      expect(runtime.session.modelPin?.model).toBe('choose-me');
      expect(mocks.getSession(runtime.session.sessionId)?.modelPin?.model).toBe('choose-me');
    });
    const deps = { activeSessions, sessionReply: async () => 'om_confirmed', lastRepoScan: new Map() };
    await handleCardAction(cardEvent, deps, APP);
    await handleCardAction(cardEvent, deps, APP);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds?.pendingRepo).toBe(false);
  });

  it.each([
    ['ordinary message', 'start in the empty workspace', false],
    ['initial passthrough command', '/goal ship the fix', false],
    ['first reply', 'open from a reply', true],
  ] as const)('keeps the no-repository direct start from %s by default or when topicStartConfirm is off', async (_kind, content, reply) => {
    const bot = getBot(APP);
    if (_kind === 'ordinary message') delete bot.config.topicStartConfirm;
    else bot.config.topicStartConfirm = false;
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    const anchor = 'om_empty_workspace_legacy';
    const messageId = reply ? 'om_empty_workspace_legacy_reply' : anchor;
    const event = makeEventData(messageId, content, reply ? anchor : undefined);
    const ctx = makeCtx(anchor, messageId);

    await (reply ? handleThreadReply(event, ctx) : handleNewTopic(event, ctx));

    const ds = activeSessions.get(sessionKey(anchor, APP));
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds?.pendingRepo).toBe(false);
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).not.toBe(true);
    const calls: unknown[][] = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls];
    expect(calls.some(call => call[3] === 'interactive')).toBe(false);
  });

  it('bare /t restores force_topic_ready for an empty model-capable workspace by default', async () => {
    const bot = getBot(APP);
    bot.config.topicStartConfirm = false;
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    const anchor = 'om_bare_empty_workspace_legacy';

    await handleNewTopic(makeEventData(anchor, '/t'), makeCtx(anchor, anchor));

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP, anchor, tr('daemon.force_topic_ready', undefined, localeForBot(APP)), 'text', true,
    ]);
  });

  it('uses the legacy repository card with direct start when the switch is off', async () => {
    const bot = getBot(APP);
    bot.config.topicStartConfirm = false;
    bot.config.workingDir = mocks.dataDir;
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    const anchor = 'om_legacy_repo_picker';

    await handleNewTopic(makeEventData(anchor, 'start with a repository'), makeCtx(anchor, anchor));

    const ds = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).not.toBe(true);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    const calls: unknown[][] = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls];
    const cardCall = calls.find(call => call[3] === 'interactive');
    expect(cardCall).toBeDefined();
    const cardJson = String(cardCall?.[2]);
    expect(cardJson).toContain(tr('card.repo.title', undefined, localeForBot(APP)));
    expect(cardJson).toContain(tr('card.btn.skip_repo', undefined, localeForBot(APP)));
    expect(cardJson).toContain('"action":"skip_repo"');
    expect(cardJson).not.toContain(tr('card.topic_start.title', undefined, localeForBot(APP)));
  });

  it('completes an already-staged startup form after the bot switch is turned off', async () => {
    const bot = getBot(APP);
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    const anchor = 'om_staged_before_opt_out';
    await handleNewTopic(makeEventData(anchor, 'finish the staged opening'), makeCtx(anchor, anchor));
    const ds: any = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    const calls: unknown[][] = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls];
    const cardCall = calls.find(call => call[3] === 'interactive');
    const elements = JSON.parse(String(cardCall?.[2])).body.elements[0].elements;
    const submit = elements.find((element: { name?: string }) => element.name === 'topic_start_submit');

    bot.config.topicStartConfirm = false;
    await handleCardAction({
      operator: { open_id: OWNER },
      action: {
        value: submit.value,
        form_value: { topic_start_path: mocks.dataDir, topic_start_model: 'choose-me' },
      },
      context: { open_message_id: ds.repoCardMessageId },
    }, { activeSessions, sessionReply: async () => 'om_confirmed', lastRepoScan: new Map() }, APP);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.session.modelPin?.model).toBe('choose-me');
  });

  it('keeps the confirmation form when the switch flips off between bare /t precheck and staging', async () => {
    const bot = getBot(APP);
    bot.config.topicStartConfirm = true;
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    const anchor = 'om_bare_flip_during_admission';
    const defaultCreateSession = mocks.createSession.getMockImplementation()!;
    // The precheck passed while on; simulate the toggle being switched off
    // after admission started but before durable staging reads the bot again.
    mocks.createSession.mockImplementationOnce((chatId: string, rootMessageId: string, title: string, chatType?: string) => {
      bot.config.topicStartConfirm = false;
      return defaultCreateSession(chatId, rootMessageId, title, chatType);
    });

    await handleNewTopic(makeEventData(anchor, '/t'), makeCtx(anchor, anchor));

    const ds = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    const calls: unknown[][] = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls];
    const cardCall = calls.find(call => call[3] === 'interactive');
    expect(cardCall).toBeDefined();
    expect(String(cardCall?.[2])).toContain(tr('card.topic_start.title', undefined, localeForBot(APP)));
  });

  it.each(['fixed workspace', 'unsupported CLI', 'explicit model'] as const)('starts directly with %s', async (kind) => {
    const bot = getBot(APP);
    bot.config.workingDir = mocks.dataDir;
    if (kind === 'fixed workspace') bot.config.defaultWorkingDir = mocks.dataDir;
    if (kind === 'unsupported CLI') bot.config.cliId = 'dsh-tui';
    const anchor = 'om_empty_workspace_direct';
    const content = kind === 'explicit model' ? '/t /model sonnet run the task' : 'run the task';
    await handleNewTopic(makeEventData(anchor, content), makeCtx(anchor, anchor));

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(activeSessions.get(sessionKey(anchor, APP))?.repoCardMessageId).toBeUndefined();
    if (kind === 'explicit model') {
      expect(activeSessions.get(sessionKey(anchor, APP))?.session.modelPin?.model).toBe('sonnet');
    }
  });

  it('keeps the real new-topic handler pending until marginal admission reaches a terminal decision', async () => {
    getBot(APP).config.defaultWorkingDir = mocks.dataDir;
    const anchor = 'om_primary_marginal_handler';
    const ctx = makeCtx(anchor, anchor);
    const queuePostAdmissionOutput = vi.fn();
    ctx.queuePostAdmissionOutput = queuePostAdmissionOutput;
    let forkOptions: any;
    mocks.forkWorker.mockImplementationOnce((ds: any, _input: unknown, _turn: unknown, options: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      forkOptions = options;
      options.marginalReclaimScheduled = true;
      options.onAdmission?.('deferred');
      return true;
    });

    let resolved = false;
    const handling = handleNewTopic(
      makeEventData(anchor, 'start after marginal reclaim'),
      ctx,
    ).then(() => { resolved = true; });
    await vi.waitFor(() => expect(forkOptions).toBeDefined());
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(queuePostAdmissionOutput).not.toHaveBeenCalled();
    expect(messageAckRegistry.get(anchor)).toMatchObject({
      status: 'buffered', reason: 'worker_admission_deferred', botAppId: APP,
    });

    forkOptions.onAdmissionBlocked({
      content: 'Memory pressure is critical',
      turnId: anchor,
    });
    forkOptions.onAdmission('rejected');
    await handling;

    expect(resolved).toBe(true);
    expect(queuePostAdmissionOutput).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Memory pressure is critical',
      providerUuid: expect.stringMatching(/^admission_blocked_[a-f0-9]{24}$/),
    }));
    expect(messageAckRegistry.get(anchor)).toMatchObject({
      status: 'rejected', reason: 'worker_admission_rejected', botAppId: APP,
    });
  });

  it.each(
    (['pinned', 'no-projects'] as const).flatMap(branch => ([
      { name: 'deferred then accepted', initial: 'deferred', terminal: 'accepted' },
      { name: 'deferred then rejected', initial: 'deferred', terminal: 'rejected' },
      { name: 'pending then accepted', initial: undefined, terminal: 'accepted' },
      { name: 'pending then rejected', initial: undefined, terminal: 'rejected' },
      { name: 'immediately accepted', initial: 'accepted', terminal: undefined },
      { name: 'immediately rejected', initial: 'rejected', terminal: undefined },
    ] as const).map(test => ({ branch, ...test }))),
  )('records $branch reserved opening admission: $name', async scenario => {
    const bot = getBot(APP);
    if (scenario.branch === 'pinned') {
      bot.config.defaultWorkingDir = mocks.dataDir;
    } else {
      // workingDir supplies the fallback cwd without pinning it; dsh-tui skips
      // the no-project confirmation and reaches the second production call site.
      bot.config.workingDir = mocks.dataDir;
      bot.config.cliId = 'dsh-tui';
    }
    const anchor = `om_reserved_${scenario.branch}_${scenario.initial ?? 'pending'}_${scenario.terminal ?? 'sync'}`;
    let forkOptions: any;
    mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, _turn: unknown, options: any) => {
      forkOptions = options;
      if (scenario.initial === 'accepted') target.worker = { killed: false, send: vi.fn() };
      if (scenario.initial) options.onAdmission?.(scenario.initial);
      return true;
    });

    await handleNewTopic(makeEventData(anchor, 'observe reserved admission'), makeCtx(anchor, anchor));

    expect(forkOptions).toBeDefined();
    const initialStatus = scenario.initial === 'accepted' ? 'consumed'
      : scenario.initial === 'rejected' ? 'rejected' : 'buffered';
    const initialReason = scenario.initial === 'deferred' ? 'worker_admission_deferred'
      : scenario.initial === 'rejected' ? 'worker_admission_rejected'
        : scenario.initial === undefined ? 'worker_admission_pending' : undefined;
    expect(messageAckRegistry.get(anchor)).toMatchObject({
      status: initialStatus,
      ...(initialReason ? { reason: initialReason } : {}),
      ...(initialStatus === 'consumed' ? { stage: 'enqueued_to_worker' } : {}),
      botAppId: APP,
    });

    if (scenario.terminal) {
      forkOptions.onAdmission(scenario.terminal);
      expect(messageAckRegistry.get(anchor)).toMatchObject({
        status: scenario.terminal === 'accepted' ? 'consumed' : 'rejected',
        ...(scenario.terminal === 'accepted'
          ? { stage: 'enqueued_to_worker' }
          : { reason: 'worker_admission_rejected' }),
        botAppId: APP,
      });
    }
  });

  it('initial raw passthrough: a failing startup form retains the command for confirmation', async () => {
    const anchor = 'om_msg_raw_passthrough';
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    mocks.replyMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_reply';
    });
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_top';
    });

    // /goal is claude-code's adapter default passthrough → initial raw passthrough route.
    await handleNewTopic(makeEventData(anchor, '/goal ship the fix'), makeCtx(anchor, anchor));

    const ds: any = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.repoCardMessageId).toBeUndefined();
    expect(ds?.session.pendingRepoSetup).toMatchObject({
      requiresConfirmation: true, rawInput: '/goal ship the fix',
    });
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(repliedText()).not.toContain(resendNotice());
  });

  it('thread auto-create: a failing startup form keeps the first reply pending', async () => {
    const anchor = 'om_autocreate_root';
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'demo', path: '/tmp/botmux-demo', type: 'repo', branch: 'main' },
    ] as any);
    mocks.replyMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_reply';
    });
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      if (args[3] === 'interactive') throw new Error('lark card send failure');
      return 'om_top';
    });

    // A reply under a root with no session → auto-create takes the picker route.
    await handleThreadReply(
      makeEventData('om_autocreate_msg', 'auto create me', anchor),
      makeCtx(anchor, 'om_autocreate_msg'),
    );

    const ds: any = activeSessions.get(sessionKey(anchor, APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.session.pendingRepoSetup).toMatchObject({
      requiresConfirmation: true, turnId: 'om_autocreate_msg',
    });
    expect(ds?.repoCardMessageId).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(repliedText()).not.toContain(resendNotice());
    expect(repliedText()).not.toContain(chooseRepoNotice());
  });

  it('a failing admitted-notice never masks the original status-reply error', async () => {
    const anchor = 'om_thread_pending_repo_3';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.pendingRepo = true;
    ds.pendingPrompt = 'durable opening';
    failRepliesMatching(
      c => c.includes(chooseRepoNotice()) || c.includes(admittedNotice()),
      'status reply transport down',
    );

    await expect(
      handleThreadReply(makeEventData('om_msg_pr3', 'follow-up work', anchor), makeCtx(anchor, 'om_msg_pr3')),
    ).rejects.toThrow('status reply transport down');

    expect(repliedText()).not.toContain(resendNotice());
    expect(ds.session.queuedActivationTail?.length ?? 0).toBe(1);
  });

  it('pre-admission failure still advises a resend (unchanged behavior)', async () => {
    const anchor = 'om_thread_pre_admission';
    seedThreadSession(anchor, 'seeded');
    mocks.downloadResources.mockRejectedValue(new Error('boom: before any admission'));

    await expect(
      handleThreadReply(makeEventData('om_msg_pre', 'never admitted', anchor), makeCtx(anchor, 'om_msg_pre')),
    ).rejects.toThrow('boom: before any admission');

    expect(repliedText()).toContain(resendNotice());
    expect(repliedText()).not.toContain(admittedNotice());
  });

  it('worker-dead refork failure still advises a resend: the turn was never accepted anywhere durable', async () => {
    const anchor = 'om_thread_refork_fail';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    mocks.forkWorker.mockImplementation(() => {
      throw new Error('fork failed: EAGAIN');
    });

    await expect(
      handleThreadReply(makeEventData('om_msg_refork', 'run the task', anchor), makeCtx(anchor, 'om_msg_refork')),
    ).rejects.toThrow('fork failed: EAGAIN');

    expect(repliedText()).toContain(resendNotice());
    expect(repliedText()).not.toContain(admittedNotice());
  });

  it.each([
    ['claude-code', 'a null worker', null],
    ['codex', 'a null worker', null],
    ['traex', 'a killed worker', { killed: true }],
  ] as const)('cold-resumes a suspended %s session for literal /goal passthrough with %s', async (cliId, label, worker) => {
    const anchor = `om_thread_dormant_goal_${cliId}_${label.replaceAll(' ', '_')}`;
    const messageId = `${anchor}_input`;
    const command = '/goal continue the previous analysis';
    getBot(APP).config.cliId = cliId;
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.worker = worker;
    ds.session.cliId = cliId;
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;
    mocks.forkWorker.mockImplementation((target: any) => {
      target.worker = { killed: false, send: vi.fn() };
      return true;
    });
    const ctx = makeCtx(anchor, messageId);

    await handleThreadReply(makeEventData(messageId, command, anchor), ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const resume = mocks.forkWorker.mock.calls[0]![2];
    expect(resume === true || resume?.resume === true).toBe(true);
    expect(ds.pendingRawInput).toBe(command);
    expect(ds.pendingRawTurnId).toBe(messageId);
    expect(ctx.ingressAdmission?.admitted).toBe(true);
    expect(repliedText()).not.toContain(tr('daemon.cmd_needs_active_cli', { cmd: '/goal' }, localeForBot(APP)));
  });

  it('does not wake a suspended session for non-cold-start /model passthrough', async () => {
    const anchor = 'om_thread_dormant_model';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.session.cliId = 'claude-code';
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;

    await handleThreadReply(
      makeEventData('om_msg_dormant_model', '/model opus', anchor),
      makeCtx(anchor, 'om_msg_dormant_model'),
    );

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRawInput).toBeUndefined();
    expect(repliedText()).toContain(tr('daemon.cmd_needs_active_cli', { cmd: '/model' }, localeForBot(APP)));
  });

  it('does not resurrect a closed session for /goal passthrough', async () => {
    const anchor = 'om_thread_closed_goal';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.session.status = 'closed';
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;

    await handleThreadReply(
      makeEventData('om_msg_closed_goal', '/goal must stay closed', anchor),
      makeCtx(anchor, 'om_msg_closed_goal'),
    );

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRawInput).toBeUndefined();
    expect(repliedText()).toContain(tr('daemon.cmd_needs_active_cli', { cmd: '/goal' }, localeForBot(APP)));
  });

  it('uses raw fork admission without waiting for or inventing durable provider proof', async () => {
    const anchor = 'om_thread_dormant_goal_primary';
    const turnId = 'om_msg_dormant_goal_primary';
    const command = '/goal raw admission must not replay';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.workerGeneration = 4;
    ds.session.workerGeneration = 4;
    ds.session.cliId = 'claude-code';
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;
    const ctx = makeCtx(anchor, turnId);
    ctx.durablePrimaryDispatch = {
      attempt: 7,
      signal: new AbortController().signal,
      admissionEvidence: { inputReachedWorker: false },
    };
    ctx.queuePostAdmissionOutput = vi.fn();
    mocks.forkWorker.mockImplementationOnce((target: any, input: unknown, resume: any, options: any) => {
      expect(input).toBe('');
      expect(resume).toMatchObject({
        resume: true,
        turnId,
        dispatchAttempt: 7,
        durablePrimaryInbox: true,
      });
      target.workerGeneration = 5;
      target.session.workerGeneration = 5;
      target.worker = { killed: false, send: vi.fn() };
      options.onAdmission?.('accepted');
      return true;
    });

    await handleThreadReply(makeEventData(turnId, command, anchor), ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ctx.ingressAdmission).toEqual({ admitted: true });
    expect(ctx.durablePrimaryDispatch.admissionEvidence.inputReachedWorker).toBe(false);
    expect(ds.session.durablePrimaryInputCommits).toBeUndefined();
    expect(ds.pendingRawInput).toBe(command);
    expect(ds.pendingRawTurnId).toBe(turnId);
  });

  it('serializes a same-turn durable retry through preparing and then accepted raw IPC evidence', async () => {
    vi.useFakeTimers();
    let releasePrepare: (() => void) | undefined;
    try {
      const anchor = 'om_thread_dormant_goal_prepare_window';
      const turnId = `${anchor}_input`;
      const command = '/goal this exact command must run once';
      const ds = seedThreadSession(anchor, 'seeded') as any;
      ds.hasHistory = true;
      ds.session.cliId = 'claude-code';
      ds.session.sessionLifecycle = 'suspended';
      ds.session.suspendedColdResume = true;
      ds.workerGeneration = 4;
      ds.session.workerGeneration = 4;
      const worker = makeFakeIpcWorker();
      let announcePrepare!: () => void;
      const prepareStarted = new Promise<void>(resolve => { announcePrepare = resolve; });
      initWorkerPool({
        sessionReply: vi.fn(async () => 'om_probe_card'),
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
        prepareRawInputTurn: async () => {
          announcePrepare();
          await new Promise<void>(resolve => { releasePrepare = resolve; });
        },
      });
      setActiveSessionsRegistry(activeSessions);
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, _resume: unknown, options: any) => {
        target.worker = worker;
        target.workerGeneration = 5;
        target.session.workerGeneration = 5;
        target.session.sessionLifecycle = 'active';
        target.session.suspendedColdResume = undefined;
        target.workerReady = true;
        options.onAdmission?.('accepted');
        return true;
      });
      const event = makeEventData(turnId, command, anchor);
      const first = makeCtx(anchor, turnId);
      first.durablePrimaryDispatch = { attempt: 1, signal: new AbortController().signal };
      first.queuePostAdmissionOutput = vi.fn();
      await handleThreadReply(event, first);
      expect(ds.pendingRawInput).toBe(command);

      __testOnly_setupWorkerHandlers(ds, worker);
      worker.emit('message', { type: 'prompt_ready' });
      await prepareStarted;
      expect(ds.pendingRawInput).toBeUndefined();
      expect(ds.rawInputFence?.holding).toBe(true);
      expect(hasCurrentDurableRawInputPreparation(ds, turnId)).toBe(true);
      expect(hasCurrentDurableRawInputDispatch(ds, turnId)).toBe(false);

      const preparingRetry = makeCtx(anchor, turnId);
      preparingRetry.durablePrimaryDispatch = { attempt: 2, signal: new AbortController().signal };
      await handleThreadReply(event, preparingRetry);
      expect(preparingRetry.ingressAdmission?.retryReason).toBe('raw passthrough is preparing CLI turn identity');
      expect(rawWrites(worker, command)).toHaveLength(0);

      releasePrepare?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.durableRawInputPreparation).toBeUndefined();
      expect(rawWrites(worker, command)).toHaveLength(1);
      expect(hasCurrentDurableRawInputDispatch(ds, turnId)).toBe(true);

      const acceptedRetry = makeCtx(anchor, turnId);
      acceptedRetry.durablePrimaryDispatch = { attempt: 3, signal: new AbortController().signal };
      await handleThreadReply(event, acceptedRetry);
      expect(acceptedRetry.ingressAdmission?.admitted).toBe(true);
      expect(acceptedRetry.ingressAdmission?.retryReason).toBeUndefined();
      expect(rawWrites(worker, command)).toHaveLength(1);
    } finally {
      releasePrepare?.();
      vi.useRealTimers();
    }
  });

  it.each(['synchronous rejected', 'deferred then rejected'] as const)('keeps %s with fork=true unadmitted and clears its exact raw turn', async admissionTiming => {
    vi.useFakeTimers();
    try {
      const anchor = `om_thread_dormant_goal_${admissionTiming.replaceAll(' ', '_')}`;
      const turnId = `${anchor}_input`;
      const ds = seedThreadSession(anchor, 'seeded') as any;
      ds.hasHistory = true;
      ds.session.sessionLifecycle = 'suspended';
      ds.session.suspendedColdResume = true;
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((_target: any, _input: unknown, _resume: unknown, options: any) => {
        admissionOptions = options;
        if (admissionTiming === 'deferred then rejected') options.marginalReclaimScheduled = true;
        options.onAdmission?.(admissionTiming === 'deferred then rejected' ? 'deferred' : 'rejected');
        return true;
      });
      const ctx = makeCtx(anchor, turnId);
      ctx.durablePrimaryDispatch = { attempt: 1, signal: new AbortController().signal };
      ctx.queuePostAdmissionOutput = vi.fn();
      const handling = handleThreadReply(makeEventData(turnId, '/goal rejected despite boolean true', anchor), ctx);
      if (admissionTiming === 'deferred then rejected') {
        await vi.advanceTimersByTimeAsync(0);
        expect(admissionOptions).toBeDefined();
        admissionOptions.onAdmission('rejected');
      }
      await handling;

      expect({
        pendingRawInput: ds.pendingRawInput,
        pendingRawTurnId: ds.pendingRawTurnId,
        pendingRawInputForkAccepted: ds.pendingRawInputForkAccepted,
        admitted: ctx.ingressAdmission?.admitted,
      }).toEqual({
        pendingRawInput: undefined,
        pendingRawTurnId: undefined,
        pendingRawInputForkAccepted: undefined,
        admitted: false,
      });
      expect(repliedText()).not.toContain(admittedNotice());
    } finally {
      vi.useRealTimers();
    }
  });

  it('cold-resumes the exact accepted raw buffer after suspend and writes it once on the replacement worker', async () => {
    vi.useFakeTimers();
    try {
      initWorkerPool({
        sessionReply: vi.fn(async () => 'om_probe_card'),
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      setActiveSessionsRegistry(activeSessions);
      __testOnly_setSuspendBackingVerifier(() => true);
      const anchor = 'om_thread_dormant_goal_suspend_before_ready';
      const turnId = `${anchor}_input`;
      const command = '/goal survive a manual suspend';
      const ds = seedThreadSession(anchor, 'seeded') as any;
      ds.hasHistory = true;
      ds.session.cliId = 'claude-code';
      ds.session.sessionLifecycle = 'suspended';
      ds.session.suspendedColdResume = true;
      ds.initConfig = { backendType: 'tmux' };
      const workers: any[] = [];
      mocks.forkWorker.mockImplementation((target: any, _input: unknown, _resume: unknown, options: any) => {
        const worker = makeFakeIpcWorker(12345 + workers.length);
        workers.push(worker);
        target.worker = worker;
        target.workerGeneration = (target.workerGeneration ?? 4) + 1;
        target.session.workerGeneration = target.workerGeneration;
        target.session.sessionLifecycle = 'active';
        target.session.suspendedColdResume = undefined;
        target.initConfig = { backendType: 'tmux' };
        target.workerReady = true;
        options?.onAdmission?.('accepted');
        return true;
      });
      const event = makeEventData(turnId, command, anchor);
      const first = makeCtx(anchor, turnId);
      first.durablePrimaryDispatch = { attempt: 1, signal: new AbortController().signal };
      await handleThreadReply(event, first);
      const firstWorker = workers[0];
      __testOnly_setupWorkerHandlers(ds, firstWorker);
      expect(ds.pendingRawInput).toBe(command);
      expect(ds.pendingRawInputForkAccepted).toBe(true);

      expect(suspendWorker(ds, 'manual_suspend')).toBe(true);
      expect(ds.worker).toBeNull();
      firstWorker.emit('message', { type: 'prompt_ready' });
      await vi.advanceTimersByTimeAsync(0);
      expect(rawWrites(firstWorker, command)).toHaveLength(0);

      const retry = makeCtx(anchor, turnId);
      retry.durablePrimaryDispatch = { attempt: 2, signal: new AbortController().signal };
      await handleThreadReply(event, retry);
      expect(mocks.forkWorker).toHaveBeenCalledTimes(2);
      expect(retry.ingressAdmission?.retryReason).toBeUndefined();
      expect(retry.ingressAdmission?.admitted).toBe(true);
      expect(ds.pendingRawInput).toBe(command);

      const replacementWorker = workers[1];
      expect(replacementWorker).not.toBe(firstWorker);
      __testOnly_setupWorkerHandlers(ds, replacementWorker);
      replacementWorker.emit('message', { type: 'prompt_ready' });
      await vi.advanceTimersByTimeAsync(0);

      expect(rawWrites(firstWorker, command)).toHaveLength(0);
      expect(rawWrites(replacementWorker, command)).toHaveLength(1);
      expect(rawWrites(firstWorker, command).length + rawWrites(replacementWorker, command).length).toBe(1);
      expect(ds.durableRawInputPreparation).toBeUndefined();
      expect(hasCurrentDurableRawInputDispatch(ds, turnId)).toBe(true);
    } finally {
      __testOnly_setSuspendBackingVerifier();
      vi.useRealTimers();
    }
  });

  it('clears the raw buffer and stays unadmitted when a dormant refork is rejected', async () => {
    const anchor = 'om_thread_dormant_goal_rejected';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;
    mocks.forkWorker.mockReturnValue(false);
    const ctx = makeCtx(anchor, 'om_msg_dormant_goal_rejected');

    await handleThreadReply(
      makeEventData(ctx.messageId, '/goal rejected before launch', anchor),
      ctx,
    );

    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawTurnId).toBeUndefined();
    expect(ctx.ingressAdmission?.admitted).not.toBe(true);
  });

  it('does not wake a dormant /goal session when the ordinary quota gate rejects the sender', async () => {
    const anchor = 'om_thread_dormant_goal_quota';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;
    getBot(APP).resolvedAllowedUsers = ['ou_someone_else'];
    const ctx = makeCtx(anchor, 'om_msg_dormant_goal_quota');

    await handleThreadReply(
      makeEventData(ctx.messageId, '/goal must not bypass quota', anchor),
      ctx,
    );

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ctx.ingressAdmission?.admitted).not.toBe(true);
    expect(repliedText()).not.toContain(tr('daemon.cmd_needs_active_cli', { cmd: '/goal' }, localeForBot(APP)));
  });

  it('keeps a dormant /goal unadmitted and advises a resend when its resume fork fails', async () => {
    const anchor = 'om_thread_dormant_goal_fork_fail';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.hasHistory = true;
    ds.session.sessionLifecycle = 'suspended';
    ds.session.suspendedColdResume = true;
    mocks.forkWorker.mockImplementation(() => {
      throw new Error('dormant raw fork failed: EAGAIN');
    });
    const ctx = makeCtx(anchor, 'om_msg_dormant_goal_fork_fail');

    await expect(handleThreadReply(
      makeEventData(ctx.messageId, '/goal retry only after failure', anchor),
      ctx,
    )).rejects.toThrow('dormant raw fork failed: EAGAIN');

    expect(ctx.ingressAdmission?.admitted).not.toBe(true);
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawTurnId).toBeUndefined();
    expect(repliedText()).toContain(resendNotice());
    expect(repliedText()).not.toContain(admittedNotice());
  });

  it('a rejected /vc-auth (pure-reply branch, no side effect) still advises a resend', async () => {
    const anchor = 'om_thread_vc_auth_help';
    seedThreadSession(anchor, 'seeded');
    failRepliesMatching(() => true, 'vc-auth usage send failure');

    await expect(
      handleThreadReply(makeEventData('om_msg_vcauth', '/vc-auth help', anchor), makeCtx(anchor, 'om_msg_vcauth')),
    ).rejects.toThrow('vc-auth usage send failure');

    expect(repliedText()).toContain(resendNotice());
    expect(repliedText()).not.toContain(admittedNotice());
  });

  it('queued-activation-pending refork clears suppressRecoveryCard (user inbound ends restart silence)', async () => {
    const anchor = 'om_thread_queued_pending';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    // Restart restore: recovery silence set, a queued activation still pending
    // from before the daemon died.
    ds.suppressRecoveryCard = true;
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = '';
    ds.session.queuedActivationTurnId = 'turn-queued-pending-1';
    mocks.forkWorker.mockImplementationOnce(() => true);

    await handleThreadReply(
      makeEventData('om_msg_qp', '继续', anchor),
      makeCtx(anchor, 'om_msg_qp'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    // This branch returns without rememberLastCliInput, so it must clear the
    // recovery flag itself once the fork is ACCEPTED — otherwise every later
    // async worker death stays muted and the session is permanently silent.
    expect(ds.suppressRecoveryCard).toBeUndefined();
  });

  it('retained-queued-activation refork clears suppressRecoveryCard too', async () => {
    const anchor = 'om_thread_queued_retained';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.suppressRecoveryCard = true;
    ds.session.queued = true;
    ds.session.queuedActivationInput = { content: 'retained opening task' };
    ds.session.queuedActivationTurnId = 'turn-queued-retained-1';
    mocks.forkWorker.mockImplementationOnce(() => true);

    await handleThreadReply(
      makeEventData('om_msg_qr', '继续任务', anchor),
      makeCtx(anchor, 'om_msg_qr'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.suppressRecoveryCard).toBeUndefined();
  });

  it('queued refork keeps suppressRecoveryCard when forkWorker returns false (rejection leg, same predicate as main refork)', async () => {
    const anchor = 'om_thread_queued_rejected';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.suppressRecoveryCard = true;
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = '';
    ds.session.queuedActivationTurnId = 'turn-queued-rejected-1';
    // false = quarantine / session no longer active non-throwing rejection;
    // the fork was not accepted, so recovery silence must survive exactly as
    // on the sync-throw path.
    mocks.forkWorker.mockImplementationOnce(() => false);

    await handleThreadReply(
      makeEventData('om_msg_qj', '继续', anchor),
      makeCtx(anchor, 'om_msg_qj'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.suppressRecoveryCard).toBe(true);
  });

  it('queued refork keeps suppressRecoveryCard when forkWorker throws synchronously (clear happens only after acceptance)', async () => {
    const anchor = 'om_thread_queued_throw';
    const ds = seedThreadSession(anchor, 'seeded') as any;
    ds.suppressRecoveryCard = true;
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = '';
    mocks.forkWorker.mockImplementationOnce(() => {
      throw new Error('fork threw: EAGAIN');
    });

    await expect(
      handleThreadReply(makeEventData('om_msg_qt', '继续', anchor), makeCtx(anchor, 'om_msg_qt')),
    ).rejects.toThrow('fork threw: EAGAIN');

    // Timing contract: the flag is cleared only AFTER forkWorker returns. A
    // sync throw keeps the silence and routes to the ingress-notice catch.
    expect(ds.suppressRecoveryCard).toBe(true);
  });

  describe('idle auto-compact arm release when worker admission fails', () => {
    const MIN = 60_000;

    function enableIdleCompact(ds: DaemonSession): void {
      applyIdleAutoCompactSetting(ds.session, { enabled: true, minutes: 20 });
    }

    /** A message-less CLI boot whose working→idle repaint must not open a warm stretch. */
    function bareColdBoot(ds: DaemonSession): number {
      ds.idleAutoCompactWarmSince = undefined;
      ds.idleSinceAt = undefined;
      delete ds.session.idleAutoCompact!.idleSince;
      const bootedAt = Date.now();
      ds.lastScreenStatus = 'working';
      stampIdleSinceAt(ds, undefined, bootedAt);
      const idleAt = bootedAt + 5 * MIN;
      ds.lastScreenStatus = 'idle';
      stampIdleSinceAt(ds, 'working', idleAt);
      return idleAt;
    }

    function sweepTwentyMinutesAfterIdle(ds: DaemonSession, idleAt: number) {
      const compact = vi.fn(() => true);
      const deps: IdleAutoCompactSweepDeps = {
        now: () => idleAt + 20 * MIN,
        supported: () => true,
        blockers: () => [],
        contextTokens: () => 150_000,
        persist: () => {},
        compact,
        notify: () => {},
        log: () => {},
      };
      const sent = runIdleAutoCompactSweep([ds], deps);
      return { sent, compact };
    }

    function expectNoCompactAfterBareColdBoot(ds: DaemonSession): void {
      const idleAt = bareColdBoot(ds);
      const { sent, compact } = sweepTwentyMinutesAfterIdle(ds, idleAt);
      expect(sent).toBe(0);
      expect(compact).not.toHaveBeenCalled();
    }

    function seedQueuedRefork(branch: 'pending' | 'retained', tag: string) {
      const anchor = `om_idle_${tag}`;
      const ds = seedThreadSession(anchor, 'seeded') as any;
      enableIdleCompact(ds);
      if (branch === 'pending') {
        ds.session.queuedActivationPending = true;
        ds.session.queuedActivationInput = '';
      } else {
        ds.session.queued = true;
        ds.session.queuedActivationInput = { content: 'retained opening task' };
      }
      ds.session.queuedActivationTurnId = `om_idle_opening_${tag}`;
      return { ds, anchor, turnId: `om_idle_follower_${tag}` };
    }

    function seedMainRefork(tag: string) {
      const anchor = `om_idle_main_${tag}`;
      const ds = seedThreadSession(anchor, 'seeded') as any;
      ds.hasHistory = true;
      enableIdleCompact(ds);
      const turnId = `om_idle_main_turn_${tag}`;
      const ctx = makeCtx(anchor, turnId);
      // This makes the existing durable-primary admission options the ones
      // forwarded to forkWorker, including their terminal callback.
      ctx.queuePostAdmissionOutput = vi.fn();
      return { ds, anchor, turnId, ctx };
    }

    function seedReservedOpening(tag: string) {
      const anchor = `om_idle_opening_${tag}`;
      const ds = seedThreadSession(anchor, 'seeded') as any;
      const turnId = `om_idle_reserved_turn_${tag}`;
      ds.pendingPrompt = 'opening task';
      ds.pendingTurnId = turnId;
      ds.pendingTrustedCaller = {
        requestLarkAppId: APP,
        requestUserOpenId: OWNER,
        senderType: 'user' as const,
      };
      enableIdleCompact(ds);
      return { ds, turnId, trustedCaller: ds.pendingTrustedCaller };
    }

    function admit(
      target: any,
      resume: any,
      options: any,
      generation: number,
      admission: 'accepted' | 'deferred' | 'rejected',
    ): void {
      resume?.onWorkerGenerationReserved?.(generation);
      target.workerGeneration = generation;
      target.session.workerGeneration = generation;
      options?.onAdmission?.(admission);
    }

    it.each([
      ['pending', 'false'],
      ['pending', 'throw'],
      ['retained', 'false'],
      ['retained', 'throw'],
    ] as const)('%s activation refork with %s releases the arm before a bare cold boot', async (branch, failure) => {
      const tag = `${branch}_${failure}`;
      const { ds, anchor, turnId } = seedQueuedRefork(branch, tag);
      if (failure === 'throw') {
        mocks.forkWorker.mockImplementationOnce(() => { throw new Error('idle probe fork failure'); });
      } else {
        mocks.forkWorker.mockImplementationOnce(() => false);
      }

      const handling = handleThreadReply(makeEventData(turnId, '继续', anchor), makeCtx(anchor, turnId));
      if (failure === 'throw') {
        await expect(handling).rejects.toThrow('idle probe fork failure');
      } else {
        await handling;
      }

      expect(ds.idleAutoCompactArm).toBeUndefined();
      expectNoCompactAfterBareColdBoot(ds);
    });

    it('main refork treats true plus synchronous rejected as no admitted turn', async () => {
      const { ds, anchor, turnId, ctx } = seedMainRefork('main_rejected');
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        admissionOptions = options;
        admit(target, resume, options, 7, 'rejected');
        return true;
      });

      await handleThreadReply(makeEventData(turnId, '继续', anchor), ctx);

      expect(admissionOptions.onAdmission).toBeTypeOf('function');
      expect(ds.idleAutoCompactArm).toBeUndefined();
      expectNoCompactAfterBareColdBoot(ds);
    });

    it('main refork withdraws a deferred arm on terminal rejection', async () => {
      const { ds, anchor, turnId, ctx } = seedMainRefork('main_deferred');
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        admissionOptions = options;
        admit(target, resume, options, 7, 'deferred');
        return true;
      });

      await handleThreadReply(makeEventData(turnId, '继续', anchor), ctx);
      expect(ds.idleAutoCompactArm).toBeDefined();

      // Capacity replay can reserve a new generation without forwarding the
      // reservation callback. The arm object is still this attempt's identity.
      ds.workerGeneration = 8;
      ds.session.workerGeneration = 8;
      admissionOptions.onAdmission('rejected');

      expect(ds.idleAutoCompactArm).toBeUndefined();
      expectNoCompactAfterBareColdBoot(ds);
    });

    it('an old deferred rejection cannot remove a newer turn arm', async () => {
      const { ds, anchor, turnId, ctx } = seedMainRefork('main_stale');
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        admissionOptions = options;
        admit(target, resume, options, 7, 'deferred');
        return true;
      });
      await handleThreadReply(makeEventData(turnId, '继续', anchor), ctx);

      ds.workerGeneration = 8;
      ds.session.workerGeneration = 8;
      noteReforkTurnStarted(ds, 'om_idle_newer_turn', vi.fn(), Date.now() + 1_000);
      const newerArm = ds.idleAutoCompactArm;
      expect(newerArm).toBeDefined();

      admissionOptions.onAdmission('rejected');

      expect(ds.idleAutoCompactArm).toBe(newerArm);
    });

    it.each(['synchronous', 'late'] as const)('main refork keeps the arm after %s accepted and compacts the warm stretch', async admissionTiming => {
      const { ds, anchor, turnId, ctx } = seedMainRefork(`main_accepted_${admissionTiming}`);
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        admissionOptions = options;
        target.worker = { killed: false, send: vi.fn() };
        if (admissionTiming === 'synchronous') admit(target, resume, options, 7, 'accepted');
        else {
          target.workerGeneration = 7;
          target.session.workerGeneration = 7;
        }
        return true;
      });

      await handleThreadReply(makeEventData(turnId, '继续', anchor), ctx);
      expect(ds.idleAutoCompactArm).toBeDefined();
      if (admissionTiming === 'late') admissionOptions.onAdmission('accepted');

      const idleAt = bareColdBoot(ds);
      const { sent, compact } = sweepTwentyMinutesAfterIdle(ds, idleAt);
      expect(sent).toBe(1);
      expect(compact).toHaveBeenCalledTimes(1);
    });

    it.each(['pending', 'retained'] as const)('%s activation refork keeps an accepted arm', async branch => {
      const { ds, anchor, turnId } = seedQueuedRefork(branch, `${branch}_accepted`);
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        target.worker = { killed: false, send: vi.fn() };
        admit(target, resume, options, 7, 'accepted');
        return true;
      });

      await handleThreadReply(makeEventData(turnId, '继续', anchor), makeCtx(anchor, turnId));
      expect(ds.idleAutoCompactArm).toBeDefined();

      const idleAt = bareColdBoot(ds);
      expect(sweepTwentyMinutesAfterIdle(ds, idleAt).sent).toBe(1);
    });

    it('reserved opening does not leave an arm for true plus rejected', () => {
      const { ds, trustedCaller } = seedReservedOpening('reserved_rejected');
      const onAdmission = vi.fn();
      const forkOptions = { onAdmission };
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, _resume: any, options: any) => {
        admit(target, _resume, options, 9, 'rejected');
        return true;
      });

      const returned = forkReservedInitialSession(ds, [], trustedCaller, forkOptions);

      expect(returned).toBe(true);
      expect(onAdmission).toHaveBeenCalledWith('rejected');
      expect(ds.idleAutoCompactArm).toBeUndefined();
      expectNoCompactAfterBareColdBoot(ds);
    });

    it('reserved opening withdraws a deferred arm on terminal rejection', () => {
      const { ds, trustedCaller } = seedReservedOpening('reserved_deferred');
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, resume: any, options: any) => {
        admissionOptions = options;
        admit(target, resume, options, 9, 'deferred');
        return true;
      });

      expect(forkReservedInitialSession(ds, [], trustedCaller, {})).toBe(true);
      expect(ds.idleAutoCompactArm).toBeDefined();

      admissionOptions.onAdmission('rejected');

      expect(ds.idleAutoCompactArm).toBeUndefined();
      expectNoCompactAfterBareColdBoot(ds);
    });

    it('reserved opening keeps a true-but-pending arm until late accepted', () => {
      const { ds, trustedCaller } = seedReservedOpening('reserved_accepted');
      let admissionOptions: any;
      mocks.forkWorker.mockImplementationOnce((target: any, _input: unknown, _resume: any, options: any) => {
        admissionOptions = options;
        target.worker = { killed: false, send: vi.fn() };
        target.workerGeneration = 9;
        target.session.workerGeneration = 9;
        return true;
      });

      expect(forkReservedInitialSession(ds, [], trustedCaller, {})).toBe(true);
      expect(ds.idleAutoCompactArm).toBeDefined();

      admissionOptions.onAdmission('accepted');
      const idleAt = bareColdBoot(ds);
      expect(sweepTwentyMinutesAfterIdle(ds, idleAt).sent).toBe(1);
    });
  });
});
