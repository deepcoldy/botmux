/**
 * 新话题首轮的被 @ 静默回执。
 *
 * 首轮被显式 @、模型以裸 BOTMUX_NOTHING_TO_SEND 收尾时，turn_terminal 要像话题回复轮
 * 一样补发一条纯文本回执；没被 @ 的首轮只有卡片标签、不发回执。回执查的是「本轮被 @」
 * 记录，它必须挂在首轮真正交给 forkWorker 的 turnId 上——turn_terminal 带回的就是它，
 * 而会话群出生等路径里这个 turnId 并不等于入站 messageId。两条路径记录时看的都是解析后的
 * mentions（camelCase openId），所以也钉住话题回复轮按 open_id 被 @ 时同样有回执。没有默认目录的 bot
 * 首轮在选仓之后才 fork（选仓卡 commitRepoSelection、文本 /repo），这两条路上的首轮同样要有回执。
 *
 * 驱动真实的 handleNewTopic（forkWorker 换成 fake worker），再把 fake worker 接到
 * 真实的 worker-pool IPC 处理器上发 turn_terminal。机器人配置为关流式卡片：这类会话
 * 不走终态条，被 @ 的静默轮靠这条文本回执闭环。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-first-turn-receipt-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    sessions,
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    addReaction: vi.fn(async () => 'reaction_received'),
    getChatMode: vi.fn(async () => 'group' as const),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_appId: string, openId: string | undefined) => (
      openId ? { openId, type: 'user' as const } : undefined
    )),
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => {
      const session = {
        sessionId: `sess-first-turn-${++seq}`,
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
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessionsStrict: vi.fn(() => [...sessions.values()]),
    closeSession: vi.fn((sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'closed';
    }),
    forkWorker: vi.fn(),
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
    addReaction: mocks.addReaction,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    createSession: mocks.createSession,
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessionsStrict: mocks.listSessionsStrict,
    closeSession: mocks.closeSession,
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return { ...actual, forkWorker: mocks.forkWorker };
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

import { mkdirSync } from 'node:fs';
import { getBot, registerBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';
import { restorePendingRepoRuntime } from '../src/core/pending-repo-journal.js';
import { lastRepoScan } from '../src/core/repo-scan-cache.js';
import { publishTopicStartCard } from '../src/im/lark/topic-start-card.js';
import { initWorkerPool, promoteQueuedActivationTail, recordTurnExplicitMention, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { t as tr, localeForBot } from '../src/i18n/index.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';

const APP = 'cli_first_turn_receipt';
const BOT_OPEN_ID = 'ou_first_turn_bot';
const CHAT = 'oc_first_turn_chat';
const OWNER = 'ou_first_turn_owner';

const sessionReplyMock = vi.fn(async (..._args: any[]) => 'om_receipt');
const forks: Array<{ ds: DaemonSession; turnId?: string }> = [];

function newTopicEvent(messageId: string, opts: { mentionBot: boolean }): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: CHAT,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: opts.mentionBot ? '@_user_1 看一下这条告警' : '看一下这条告警' }),
      ...(opts.mentionBot
        ? {
            mentions: [{
              key: '@_user_1',
              name: 'ReceiptBot',
              id: { open_id: BOT_OPEN_ID, union_id: 'on_first_turn_bot', user_id: '' },
              tenant_key: 'tenant',
            }],
          }
        : {}),
      create_time: String(Date.now()),
    },
  };
}

function inlinePost(messageId: string, mentionId: string): any {
  const event = newTopicEvent(messageId, { mentionBot: false });
  event.message.message_type = 'post';
  event.message.content = JSON.stringify({ zh_cn: { title: '', content: [[
    { tag: 'at', user_id: mentionId, user_name: '成员' }, { tag: 'text', text: ' 看一下这条告警' },
  ]] } });
  return event;
}

function newTopicCtx(messageId: string, extra: Record<string, unknown> = {}): any {
  return {
    chatId: CHAT,
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor: messageId,
    larkAppId: APP,
    ...extra,
  };
}

function silentTerminal(ds: DaemonSession, turnId: string, dispatchAttempt?: number): void {
  (ds.worker as any).emit('message', {
    type: 'turn_terminal',
    sessionId: ds.session.sessionId,
    turnId,
    status: 'completed',
    outputDisposition: 'nothing_to_send',
    ...(dispatchAttempt === undefined ? {} : { dispatchAttempt }),
  });
}

function receiptTurnIds(): string[] {
  const receipt = tr('worker.silent_turn_receipt', undefined, localeForBot(APP));
  return sessionReplyMock.mock.calls
    .filter(call => call[1] === receipt)
    .map(call => String(call[4]));
}

/** Wire the single forked fake worker to the real worker-pool IPC handlers. */
function wireFirstFork(): { ds: DaemonSession; turnId: string } {
  expect(forks).toHaveLength(1);
  const { ds, turnId } = forks[0]!;
  expect(turnId).toBeTruthy();
  initWorkerPool({
    sessionReply: sessionReplyMock,
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
  __testOnly_setupWorkerHandlers(ds, ds.worker as any);
  return { ds, turnId: turnId! };
}

async function startFirstTurn(data: any, ctx: any): Promise<{ ds: DaemonSession; turnId: string }> {
  // These cases exercise the immediate opening, which uses a fixed workspace.
  getBot(APP).config.defaultWorkingDir = '/tmp';
  await handleNewTopic(data, ctx);
  return wireFirstFork();
}

/** Open a new topic on a bot without a default directory: the opening is
 *  staged behind the repo picker card and nothing is forked yet. */
async function stageBehindRepoPicker(messageId: string, data = newTopicEvent(messageId, { mentionBot: true })): Promise<DaemonSession> {
  getBot(APP).config.topicStartConfirm = true;
  mocks.scanMultipleProjects.mockReturnValue([
    { name: 'demo', path: '/tmp', type: 'repo', branch: 'main' },
  ] as any);
  await handleNewTopic(data, newTopicCtx(messageId));
  const ds = activeSessions.get(sessionKey(messageId, APP))!;
  expect(ds.pendingRepo).toBe(true);
  expect(ds.repoCardMessageId).toBeTruthy();
  expect(forks).toHaveLength(0);
  return ds;
}

/** Commit through the actual schema-2.0 startup form, not the legacy card helper. */
async function confirmTopicStartForReceipt(ds: DaemonSession, rootId: string): Promise<void> {
  await handleCardAction({
    operator: { open_id: OWNER },
    action: {
      value: { action: 'topic_start_submit', root_id: rootId, session_id: ds.session.sessionId },
      form_value: { topic_start_path: '/tmp' },
    },
    context: { open_message_id: ds.repoCardMessageId },
  }, {
    activeSessions,
    sessionReply: vi.fn(async () => 'om_confirm'),
    lastRepoScan: new Map(),
  }, APP);
  expect(ds.pendingRepo).toBe(false);
}

describe('new-topic first turn: explicit-@ silent receipt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mkdirSync(mocks.dataDir, { recursive: true });
    mocks.sessions.clear();
    activeSessions.clear();
    forks.length = 0;
    sessionReplyMock.mockResolvedValue('om_receipt');
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.scanMultipleProjects.mockReturnValue([]);
    mocks.getAvailableBots.mockResolvedValue([]);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    mocks.forkWorker.mockImplementation((ds: any, _input: unknown, turn: any) => {
      const worker = new EventEmitter() as any;
      worker.killed = false;
      worker.send = vi.fn();
      worker.kill = vi.fn();
      worker.pid = 4242;
      worker.stdout = new EventEmitter();
      worker.stderr = new EventEmitter();
      ds.worker = worker;
      forks.push({ ds, turnId: turn ? turn.turnId : undefined });
      return true;
    });
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    bot.botOpenId = BOT_OPEN_ID;
  });

  it('skips the Bot roster request for a native P2P opening', async () => {
    const id = 'om_native_p2p_roster';
    const data = newTopicEvent(id, { mentionBot: false });
    data.message.chat_type = 'p2p';
    const ctx = newTopicCtx(id, {
      chatType: 'p2p', scope: 'chat', anchor: CHAT,
      nativeP2pSubstituteInbound: true, personalBridgeInbound: true,
    });
    await startFirstTurn(data, ctx);
    expect(mocks.getAvailableBots).not.toHaveBeenCalled();
  });

  it.each([BOT_OPEN_ID, 'ou_other'])('uses the actual inline @ in the opening post (%s)', async mentionId => {
    const id = 'om_inline_open';
    const { ds, turnId } = await startFirstTurn(inlinePost(id, mentionId), newTopicCtx(id, { replyAnchorMessageId: 'om_intro' }));
    silentTerminal(ds, turnId);
    await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(turnId));
    expect(receiptTurnIds()).toEqual(mentionId === BOT_OPEN_ID ? [turnId] : []);
  });

  it.each(['card', 'command', 'legacy', 'quote'] as const)('restores only the original inline mention from the picker journal (%s)', async mode => {
    const id = 'om_inline_picker';
    const event = inlinePost(id, mode === 'quote' ? 'ou_other' : BOT_OPEN_ID);
    if (mode === 'quote') {
      const body = JSON.parse(event.message.content);
      body.quote = { content: [[{ tag: 'at', user_id: BOT_OPEN_ID }]] };
      event.message.content = JSON.stringify(body);
    }
    const ds = await stageBehindRepoPicker(id, event);
    const setup = structuredClone(ds.session.pendingRepoSetup!);
    expect(setup.mentions ?? []).toEqual([]);
    if (mode === 'legacy') delete setup.inlineMention;
    ds.session.pendingRepoSetup = setup;
    ds.pendingInlineMention = undefined;
    expect(restorePendingRepoRuntime(ds)).toBe(true);
    if (mode === 'command') {
      const cmd = newTopicEvent('om_unblock', { mentionBot: false });
      cmd.message.root_id = id;
      cmd.message.content = JSON.stringify({ text: '/repo 1' });
      await handleThreadReply(cmd, newTopicCtx('om_unblock', { anchor: id }));
    } else {
      await confirmTopicStartForReceipt(ds, id);
    }
    const { turnId } = wireFirstFork();
    silentTerminal(ds, turnId);
    await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(turnId));
    expect(receiptTurnIds()).toEqual(mode === 'legacy' || mode === 'quote' ? [] : [turnId]);
  });

  it('does not arm a receipt when a follower cannot enter the picker queue', async () => {
    const root = 'om_picker_unauthorized';
    const ds = await stageBehindRepoPicker(root);
    const reply = inlinePost('om_unauthorized_follower', BOT_OPEN_ID);
    reply.sender.sender_id.open_id = 'ou_not_allowed';
    reply.message.root_id = root;
    await handleThreadReply(reply, newTopicCtx(reply.message.message_id, { anchor: root, senderOpenId: 'ou_not_allowed' }));
    expect(ds.session.queuedActivationTail?.some(entry => entry.turnId === reply.message.message_id)).not.toBe(true);
    expect(ds.turnExplicitMentions?.has(reply.message.message_id)).not.toBe(true);
    expect(receiptTurnIds()).toEqual([]);
  });

  it('owes a receipt only for the mentioned follower behind the workspace picker', async () => {
    const root = 'om_picker_with_followers';
    const ds = await stageBehindRepoPicker(root);
    const followers = [['om_mention_follower', BOT_OPEN_ID], ['om_plain_follower', 'ou_other']] as const;
    for (const [id, target] of followers) {
      const reply = inlinePost(id, target);
      reply.message.root_id = root;
      await handleThreadReply(reply, newTopicCtx(id, { anchor: root }));
    }
    expect(ds.session.queuedActivationTail?.map(turn => turn.turnId)).toEqual(followers.map(([id]) => id));
    await confirmTopicStartForReceipt(ds, root);
    wireFirstFork();
    // Rebuild from the durable FIFO. Mere admission should not arm a receipt.
    expect(ds.turnExplicitMentions?.has('om_mention_follower')).not.toBe(true);
    // A re-dispatch for a formerly mentioned delivery must honor its own record.
    ds.turnExplicitMentions!.add('om_plain_follower');
    for (const [id] of followers) {
      ds.session.queuedActivationPending = false;
      expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);
      expect(ds.session.queuedActivationTurnId).toBe(id);
      silentTerminal(ds, id);
    }
    await vi.waitFor(() => expect(receiptTurnIds()).toEqual(['om_mention_follower']));
  });

  it('posts exactly one receipt when the opening message explicitly @-mentions the bot', async () => {
    const { ds, turnId } = await startFirstTurn(
      newTopicEvent('om_first_turn_at', { mentionBot: true }),
      newTopicCtx('om_first_turn_at'),
    );

    silentTerminal(ds, turnId);

    await vi.waitFor(() => expect(receiptTurnIds()).toEqual([turnId]));
    const receiptCall = sessionReplyMock.mock.calls.find(call => call[4] === turnId)!;
    expect(receiptCall[2]).toBe('text');
    expect(String(receiptCall[1])).not.toContain('<at');

    // A dispatchAttempt replay of the same terminal must not post a second receipt.
    silentTerminal(ds, turnId);
    await new Promise(r => setTimeout(r, 20));
    expect(receiptTurnIds()).toEqual([turnId]);
  });

  it('posts no receipt when the bot config disables silentTurnReceipt', async () => {
    getBot(APP).config.silentTurnReceipt = false;
    try {
      const { ds, turnId } = await startFirstTurn(
        newTopicEvent('om_first_turn_silent_off', { mentionBot: true }),
        newTopicCtx('om_first_turn_silent_off'),
      );

      // Processing-complete signal, not a fixed sleep: every processed
      // terminal re-marks the silent-idle flag, so clear it before each emit
      // and wait for the re-mark. The gate decision runs in the same block as
      // the re-mark, so once the signal fires this emit can no longer send.
      const silentTerminalProcessed = async (dispatchAttempt?: number): Promise<void> => {
        ds.silentIdleTurnId = undefined;
        silentTerminal(ds, turnId, dispatchAttempt);
        await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(turnId));
        // Standard settle of this file's negative assertions: give an
        // in-flight receipt (if the gate were broken) the window the positive
        // path needs to land, then require that none did.
        await new Promise(r => setTimeout(r, 20));
        expect(receiptTurnIds()).toEqual([]);
        expect(sessionReplyMock).not.toHaveBeenCalled();
      };

      // First terminal, mention record armed: the config gate itself keeps
      // the receipt unposted — the record is consumed, nothing is claimed.
      await silentTerminalProcessed(1);

      // Duplicate IPC of the same attempt: the record is gone, still nothing.
      await silentTerminalProcessed(1);

      // dispatchAttempt replay with the mention record re-armed — a
      // re-dispatch re-runs the daemon's record step, so this terminal DOES
      // re-enter the receipt publisher: the gate, not record consumption,
      // must be what keeps the replay silent.
      recordTurnExplicitMention(ds, turnId, true);
      await silentTerminalProcessed(2);
    } finally {
      delete getBot(APP).config.silentTurnReceipt;
    }
  });

  it('suppresses an in-flight receipt when the opt-out flips off before the write boundary', async () => {
    // The entry gate only decides once; the config can change while the receipt
    // routes through async delivery. beforeWrite must re-read live config.
    delete getBot(APP).config.silentTurnReceipt;
    let sent = 0;
    sessionReplyMock.mockImplementation(async (...args: any[]) => {
      const opts = args[5] as { beforeWrite?: () => void } | undefined;
      getBot(APP).config.silentTurnReceipt = false; // flip after routing started
      opts?.beforeWrite?.(); // must throw receiptSuppressedBeforeWrite
      sent += 1; // reached only if the write boundary accepted the send
      return 'om_sent';
    });
    try {
      const { ds, turnId } = await startFirstTurn(
        newTopicEvent('om_first_turn_live_off', { mentionBot: true }),
        newTopicCtx('om_first_turn_live_off'),
      );

      silentTerminal(ds, turnId, 1);
      await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(turnId));
      await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalled());
      // Let the rejected write-boundary promise settle through its catch.
      await new Promise(r => setTimeout(r, 20));

      expect(sent).toBe(0);
    } finally {
      delete getBot(APP).config.silentTurnReceipt;
      sessionReplyMock.mockReset();
      sessionReplyMock.mockResolvedValue('om_receipt');
    }
  });

  it('keys the receipt on the forked turn id when it differs from the inbound message id', async () => {
    // Session-group birth re-enters with the in-group intro as the reply anchor:
    // the first turn runs as that id while messageId stays the original message.
    const { ds, turnId } = await startFirstTurn(
      newTopicEvent('om_first_turn_source', { mentionBot: true }),
      newTopicCtx('om_first_turn_source', { replyAnchorMessageId: 'om_first_turn_intro' }),
    );
    expect(turnId).toBe('om_first_turn_intro');

    silentTerminal(ds, 'om_first_turn_source');
    silentTerminal(ds, turnId);

    await vi.waitFor(() => expect(receiptTurnIds()).toContain(turnId));
    await new Promise(r => setTimeout(r, 20));
    expect(receiptTurnIds()).toEqual([turnId]);
  });

  it('posts no receipt for a silent first turn that did not @-mention the bot', async () => {
    const { ds, turnId } = await startFirstTurn(
      newTopicEvent('om_first_turn_plain', { mentionBot: false }),
      newTopicCtx('om_first_turn_plain'),
    );

    silentTerminal(ds, turnId);

    await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(turnId));
    await new Promise(r => setTimeout(r, 20));
    expect(receiptTurnIds()).toEqual([]);
  });

  it('a later thread reply that @-mentions the bot by open_id gets the same receipt', async () => {
    const { ds } = await startFirstTurn(
      newTopicEvent('om_thread_root', { mentionBot: false }),
      newTopicCtx('om_thread_root'),
    );
    ds.cliReady = true;
    ds.hasHistory = true;
    const reply = newTopicEvent('om_thread_reply_at', { mentionBot: true });
    reply.message.root_id = 'om_thread_root';
    await handleThreadReply(reply, newTopicCtx('om_thread_reply_at', { anchor: 'om_thread_root' }));
    expect((ds.worker as any).send).toHaveBeenCalled();

    silentTerminal(ds, 'om_thread_reply_at');

    await vi.waitFor(() => expect(receiptTurnIds()).toEqual(['om_thread_reply_at']));
  });

  it('repo picker card: the first turn forked after the selection posts the receipt', async () => {
    const ds = await stageBehindRepoPicker('om_picker_at');

    await confirmTopicStartForReceipt(ds, 'om_picker_at');
    const { turnId } = wireFirstFork();
    expect(turnId).toBe('om_picker_at');

    silentTerminal(ds, turnId);

    await vi.waitFor(() => expect(receiptTurnIds()).toEqual([turnId]));
  });

  it.each(['new', 'legacy'] as const)('an empty Codex App bare /t confirmation boots idle for the next real opening (%s journal)', async journal => {
    const bot = getBot(APP);
    bot.config.cliId = 'codex-app';
    bot.config.topicStartConfirm = true;
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    mocks.scanMultipleProjects.mockReturnValue([]);
    const id = 'om_empty_codex_bare';
    const event = newTopicEvent(id, { mentionBot: false });
    event.message.content = JSON.stringify({ text: '/t' });
    await handleNewTopic(event, newTopicCtx(id));
    const ds = activeSessions.get(sessionKey(id, APP))!;
    expect(ds.pendingRepo).toBe(true);
    if (journal === 'legacy') {
      ds.session.pendingRepoSetup!.codexAppText = '';
      expect(restorePendingRepoRuntime(ds)).toBe(true);
    }
    expect(ds.pendingCodexAppText).toBeUndefined();
    await confirmTopicStartForReceipt(ds, id);
    expect(forks).toHaveLength(1);
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  it('skips the Bot roster when an idle native P2P session receives its first real input', async () => {
    const bot = getBot(APP);
    bot.config.cliId = 'codex-app';
    bot.config.topicStartConfirm = true;
    bot.config.workingDir = mocks.dataDir;
    bot.config.customModels = ['choose-me'];
    bot.config.customModelsOnly = true;
    const id = 'om_native_idle_root';
    const event = newTopicEvent(id, { mentionBot: false });
    event.message.content = JSON.stringify({ text: '/t' });
    await handleNewTopic(event, newTopicCtx(id));
    const ds = activeSessions.get(sessionKey(id, APP))!;
    await confirmTopicStartForReceipt(ds, id);
    expect(ds.session.initialUserTurnPending).toBe(true);
    mocks.getAvailableBots.mockClear();
    const followup = newTopicEvent('om_native_idle_first_input', { mentionBot: false });
    followup.message.root_id = id;
    await handleThreadReply(followup, newTopicCtx('om_native_idle_first_input', {
      anchor: id, nativeP2pSubstituteInbound: true, personalBridgeInbound: true,
    }));
    expect(mocks.getAvailableBots).not.toHaveBeenCalled();
  });

  it('numeric /repo follows the restored card after its in-memory scan cache is lost', async () => {
    const root = 'om_repo_cache_lost';
    const ds = await stageBehindRepoPicker(root);
    lastRepoScan.clear();
    ds.repoCardMessageId = undefined;
    ds.session.pendingRepoSetup!.repoCardMessageId = undefined;
    await publishTopicStartCard(ds, activeSessions, async () => 'om_restored_card');
    expect(ds.topicStartRepoChoices?.[0]?.path).toBe('/tmp');
    const repoCmd = newTopicEvent('om_repo_cache_lost_cmd', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo 1' });
    repoCmd.message.root_id = root;
    await handleThreadReply(repoCmd, newTopicCtx('om_repo_cache_lost_cmd', { anchor: root }));
    expect(forks).toHaveLength(1);
  });

  it('does not use a sibling topic scan when the restored picker cannot be published', async () => {
    const root = 'om_repo_unpublished';
    const ds = await stageBehindRepoPicker(root);
    delete ds.topicStartRepoChoices;
    expect(restorePendingRepoRuntime(ds)).toBe(true);
    lastRepoScan.set(CHAT, [{ name: 'sibling', path: '/tmp', type: 'repo', branch: 'main' }]);
    await publishTopicStartCard(ds, activeSessions, async (_anchor, _content, msgType) => {
      if (msgType === 'interactive') throw new Error('picker unavailable');
      return 'om_reopen_hint';
    });

    const repoCmd = newTopicEvent('om_repo_unpublished_cmd', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo 1' });
    repoCmd.message.root_id = root;
    await handleThreadReply(repoCmd, newTopicCtx('om_repo_unpublished_cmd', { anchor: root }));

    expect(forks).toHaveLength(0);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.topicStartRepoChoices).toBeUndefined();
  });

  it('uses only visible repository choices for numeric /repo after publishing a card', async () => {
    const root = 'om_repo_visible_choices';
    const ds = await stageBehindRepoPicker(root);
    const visible = { name: 'visible', path: '/tmp', type: 'repo', branch: 'main' } as const;
    await publishTopicStartCard(ds, activeSessions, async () => 'om_visible_card', {
      projects: [
        { ...visible, name: 'filtered', path: `/${'x'.repeat(513)}` },
        visible,
      ],
    });
    expect(ds.topicStartRepoChoices).toEqual([visible]);
    const repoCmd = newTopicEvent('om_repo_visible_choices_cmd', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo 1' });
    repoCmd.message.root_id = root;
    await handleThreadReply(repoCmd, newTopicCtx('om_repo_visible_choices_cmd', { anchor: root }));

    expect(forks).toHaveLength(1);
    expect(ds.session.workingDir).toBe(visible.path);
  });

  it.each(['reply', 'persist'] as const)('keeps the visible card and its numeric choices when a refresh fails (%s)', async failure => {
    const root = `om_repo_refresh_${failure}`;
    const ds = await stageBehindRepoPicker(root);
    const oldCard = ds.repoCardMessageId;
    mocks.scanMultipleProjects.mockReturnValue([
      { name: 'replacement', path: mocks.dataDir, type: 'repo', branch: 'main' },
    ] as any);
    if (failure === 'persist') {
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('persist unavailable'); });
    }
    await publishTopicStartCard(ds, activeSessions, async (_anchor, _content, msgType) => {
      if (failure === 'reply' && msgType === 'interactive') throw new Error('reply unavailable');
      return 'om_refresh_failed';
    });
    expect(ds.repoCardMessageId).toBe(oldCard);
    expect(ds.topicStartRepoChoices?.[0]?.path).toBe('/tmp');

    const repoCmd = newTopicEvent(`om_repo_refresh_${failure}_cmd`, { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo 1' });
    repoCmd.message.root_id = root;
    await handleThreadReply(repoCmd, newTopicCtx(`om_repo_refresh_${failure}_cmd`, { anchor: root }));
    expect(forks).toHaveLength(1);
    expect(ds.session.workingDir).toBe('/tmp');
  });

  it('keeps numeric choices isolated between pending topics in the same chat', async () => {
    getBot(APP).config.topicStartConfirm = true;
    const alpha = { name: 'alpha', path: '/tmp', type: 'repo', branch: 'main' } as any;
    const beta = { name: 'beta', path: mocks.dataDir, type: 'repo', branch: 'main' } as any;
    mocks.scanMultipleProjects
      .mockReturnValueOnce([alpha, beta])
      .mockReturnValueOnce([beta, alpha]);
    await handleNewTopic(newTopicEvent('om_topic_order_a', { mentionBot: true }), newTopicCtx('om_topic_order_a'));
    await handleNewTopic(newTopicEvent('om_topic_order_b', { mentionBot: true }), newTopicCtx('om_topic_order_b'));
    const a = activeSessions.get(sessionKey('om_topic_order_a', APP))!;
    const b = activeSessions.get(sessionKey('om_topic_order_b', APP))!;
    expect(a.topicStartRepoChoices?.map(project => project.path)).toEqual(['/tmp', mocks.dataDir]);
    expect(b.topicStartRepoChoices?.map(project => project.path)).toEqual([mocks.dataDir, '/tmp']);
    expect(lastRepoScan.get(CHAT)?.[0]?.path).toBe(mocks.dataDir);

    const repoCmd = newTopicEvent('om_topic_order_a_cmd', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo 1' });
    repoCmd.message.root_id = 'om_topic_order_a';
    await handleThreadReply(repoCmd, newTopicCtx('om_topic_order_a_cmd', { anchor: 'om_topic_order_a' }));
    expect(forks).toHaveLength(1);
    expect(a.session.workingDir).toBe('/tmp');
  });

  it.each([true, false])('revalidates explicit /repo authorization after the roster wait (requiresConfirmation=%s)', async requiresConfirmation => {
    const root = requiresConfirmation ? 'om_repo_revoke_confirmed' : 'om_repo_revoke_legacy';
    const ds = await stageBehindRepoPicker(root);
    if (!requiresConfirmation) delete ds.session.pendingRepoSetup!.requiresConfirmation;
    // An administrator may unblock somebody else's pending topic. The owner
    // exception must not keep that administrator authorized after revocation.
    ds.session.ownerOpenId = 'ou_topic_owner';
    const priorWorkingDir = ds.session.workingDir;
    const repoCmd = newTopicEvent('om_repo_revoke_msg', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: '/repo /tmp' });
    repoCmd.message.root_id = root;
    let releaseRoster!: (bots: []) => void;
    mocks.getAvailableBots.mockReturnValueOnce(new Promise(resolve => { releaseRoster = resolve; }));
    const running = handleThreadReply(repoCmd, newTopicCtx('om_repo_revoke_msg', { anchor: root }));
    try {
      await vi.waitFor(() => expect(mocks.getAvailableBots).toHaveBeenCalledOnce());
      const bot = getBot(APP);
      bot.config.allowedUsers = ['ou_admin'];
      bot.resolvedAllowedUsers = ['ou_admin'];
    } finally {
      releaseRoster([]);
      await running;
    }

    expect(forks).toHaveLength(0);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.session.workingDir).toBe(priorWorkingDir);
    expect(ds.pendingPrompt).toContain('看一下这条告警');
    expect(mocks.replyMessage.mock.calls.map(call => String(call[2])).join('\n'))
      .toContain(tr('daemon.cmd_allowed_users_only', { cmd: '/repo' }, localeForBot(APP)));
  });

  it('reports a rejected explicit /repo launch and allows a later retry', async () => {
    const root = 'om_repo_rejected_retry';
    const ds = await stageBehindRepoPicker(root);
    const cardId = ds.repoCardMessageId;
    const priorWorkingDir = ds.session.workingDir;
    mocks.forkWorker.mockImplementationOnce(() => false);
    const rejected = newTopicEvent('om_repo_rejected_msg', { mentionBot: false });
    rejected.message.content = JSON.stringify({ text: '/repo /tmp' });
    rejected.message.root_id = root;
    await handleThreadReply(rejected, newTopicCtx('om_repo_rejected_msg', { anchor: root }));

    expect(forks).toHaveLength(0);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.session.workingDir).toBe(priorWorkingDir);
    expect(ds.repoCardMessageId).toBe(cardId);
    expect(mocks.replyMessage.mock.calls.map(call => String(call[2])).join('\n'))
      .toContain(tr('card.topic_start.failed', undefined, localeForBot(APP)));

    const retry = newTopicEvent('om_repo_retry_msg', { mentionBot: false });
    retry.message.content = JSON.stringify({ text: '/repo /tmp' });
    retry.message.root_id = root;
    await handleThreadReply(retry, newTopicCtx('om_repo_retry_msg', { anchor: root }));
    expect(forks).toHaveLength(1);
    expect(ds.pendingRepo).toBe(false);
  });

  it.each(['/repo 1', '/repo /tmp'] as const)('text %s: the first turn forked by the command posts the receipt for the opening', async command => {
    const ds = await stageBehindRepoPicker('om_repo_cmd_at');
    // The /repo message itself does not @ the bot: the receipt is owed by the
    // opening message it unblocks. An explicit number/path keeps the published
    // direct-start command semantics rather than reopening the startup form.
    const repoCmd = newTopicEvent('om_repo_cmd_msg', { mentionBot: false });
    repoCmd.message.content = JSON.stringify({ text: command });
    repoCmd.message.root_id = 'om_repo_cmd_at';
    await handleThreadReply(repoCmd, newTopicCtx('om_repo_cmd_msg', { anchor: 'om_repo_cmd_at' }));
    const { turnId } = wireFirstFork();
    expect(turnId).toBe('om_repo_cmd_at');

    silentTerminal(ds, turnId);

    await vi.waitFor(() => expect(receiptTurnIds()).toEqual([turnId]));
  });
});
