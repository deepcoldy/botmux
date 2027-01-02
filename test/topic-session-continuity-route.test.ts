/**
 * Topic session continuity through the REAL daemon route (`handleThreadReply`
 * → handleThreadReplyAdmitted). A message reaching a topic whose session for
 * this bot was closed used to always get a brand-new CLI session; a lead's
 * `dispatch --into` follow-up then hit an executor with no memory of the work.
 *
 * Pins:
 *   - default: the topic's last closed session is resumed, no new session row;
 *   - a session a human closed (/close, card) is not resumed: fresh, with reason;
 *   - `@session fresh` from a peer bot starts fresh and is stripped from the body;
 *   - the same text from a human is ordinary content (the session is resumed);
 *   - a failed resume falls back to a fresh session that records why.
 *
 * Run: bun x vitest run --project unit test/topic-session-continuity-route.test.ts
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const ownRoot = `${process.env.TMPDIR ?? '/tmp'}/botmux-topic-cont-${process.pid}`;
  const dataDir = `${ownRoot}/data`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  return {
    ownRoot,
    dataDir,
    replyMessage: vi.fn(async (..._args: any[]) => 'om_reply'),
    sendMessage: vi.fn(async (..._args: any[]) => 'om_sent'),
    resolveMessageSenderUnionId: vi.fn(async () => null),
    getChatMode: vi.fn(async () => 'topic' as 'group' | 'topic' | 'p2p'),
    resolveSender: vi.fn(async (_appId: string, openId?: string, senderType?: string) => (
      openId ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const } : undefined
    )),
    forkWorker: vi.fn((..._args: any[]) => undefined),
    sendWorkerInput: vi.fn((..._args: any[]) => true),
    downloadResources: vi.fn(async (..._args: any[]) => ({ attachments: [] as unknown[], needLogin: false })),
    closedRows: [] as any[],
    createdSessions: [] as any[],
    createSession: vi.fn(function (chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') {
      const session = {
        sessionId: `sess-new-${++seq}`, chatId, rootMessageId, title, status: 'active' as const,
        createdAt: new Date().toISOString(), chatType,
      };
      mocks.createdSessions.push(session);
      return session;
    }),
    updateSession: vi.fn(),
    resumeSession: vi.fn(async (..._args: any[]): Promise<any> => ({ ok: false, error: 'not_found' })),
    closeSession: vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true, outcome: 'closed', alreadyClosed: false, known: true })),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    getChatMode: mocks.getChatMode,
    getChatModeStrict: mocks.getChatMode,
    resolveMessageSenderUnionId: mocks.resolveMessageSenderUnionId,
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'topic' as const })),
    getChatInfo: vi.fn(async () => ({ userCount: 1, botCount: 2 })),
    getChatRoutingFacts: vi.fn(async () => ({ external: false, mode: 'group' as const })),
    listChatBotMembers: vi.fn(async () => []),
    resolveAllowedUsersWithMap: vi.fn(async (_appId: string, users: string[]) => ({ resolved: users, map: new Map() })),
    sendUserMessage: vi.fn(async () => 'om_dm'),
    updateMessage: vi.fn(async () => undefined),
    addReaction: vi.fn(async () => 'reaction'),
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    createSession: mocks.createSession,
    updateSession: mocks.updateSession,
    listSessions: () => [...actual.listSessions(), ...mocks.closedRows],
    listSessionsStrict: () => [...actual.listSessionsStrict(), ...mocks.closedRows],
    getOwnedSession: (sessionId: string) => mocks.closedRows.find(row => row.sessionId === sessionId) ?? actual.getOwnedSession(sessionId),
  };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: (...args: any[]) => mocks.forkWorker(...args),
    sendWorkerInput: (...args: any[]) => mocks.sendWorkerInput(...args),
    closeSession: (...args: any[]) => mocks.closeSession(...args),
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    downloadResources: (...args: any[]) => mocks.downloadResources(...args),
    resumeSession: (...args: any[]) => mocks.resumeSession(...args),
    closeSession: (...args: any[]) => mocks.closeSession(...args),
  };
});

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import { ensureCrossChatFollowThreadAtBinding } from '../src/services/cross-chat-follow-thread-store.js';
import { resolveCrossChatFollowedThread } from '../src/services/cross-chat-thread-binding.js';

import * as historyReader from '../src/im/lark/public-conversation.js';
import * as substituteRuntime from '../src/core/personal-substitute-runtime.js';
import * as entryAgent from '../src/im/lark/mention-entry-agent.js';
import * as larkClient from '../src/im/lark/client.js';

import { registerBot, getBot } from '../src/bot-registry.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_sessionRotation as sessionRotation,
} from '../src/daemon.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { t as tr } from '../src/i18n/index.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import {
  __testOnly_dispatchHumanMessageViaHandlers as dispatchHumanMessage,
  type RoutingContext,
} from '../src/im/lark/event-dispatcher.js';

const APP = 'topic_cont_worker_app';
const APP_OPEN_ID = 'ou_topic_cont_worker';
const LEAD_OPEN_ID = 'ou_topic_cont_lead';
const OWNER = 'ou_topic_cont_owner';
const CHAT = 'oc_topic_cont_chat';
const ROOT = 'om_topic_cont_root';
let seq = 0;

function closedRow(extra: Record<string, unknown> = {}): any {
  return {
    sessionId: 'sess-old-1', chatId: CHAT, rootMessageId: ROOT, title: 'old work', status: 'closed',
    createdAt: '2026-11-04T07:08:02.000Z', closedAt: '2026-11-04T18:20:27.000Z', chatType: 'group',
    larkAppId: APP, ownerOpenId: OWNER, scope: 'thread', cliId: 'claude-code', cliSessionId: 'cli-old-1', ...extra,
  };
}

function event(
  text: string,
  from: 'bot' | 'human' | 'stranger-bot' | 'stranger-human',
  opts: { mentionWorker?: boolean } = {},
): { data: any; ctx: RoutingContext } {
  const messageId = `om_topic_cont_msg_${++seq}`;
  const mentionWorker = opts.mentionWorker ?? true;
  const sender = {
    bot: { sender_id: { open_id: LEAD_OPEN_ID }, sender_type: 'app' },
    human: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    'stranger-bot': { sender_id: { open_id: 'ou_topic_cont_stranger_bot' }, sender_type: 'app' },
    'stranger-human': { sender_id: { open_id: 'ou_topic_cont_stranger' }, sender_type: 'user' },
  }[from];
  const data = {
    sender,
    message: {
      message_id: messageId, chat_id: CHAT, chat_type: 'group', message_type: 'text',
      root_id: ROOT, thread_id: 'omt_topic_cont', // Same layout as `botmux dispatch`: the @ line, a blank line, then the brief.
      content: JSON.stringify({ text: mentionWorker ? `@_user_1\n\n${text}` : text }),
      create_time: String(Date.now()),
      mentions: mentionWorker ? [{ key: '@_user_1', name: 'Worker', id: { open_id: APP_OPEN_ID }, id_type: 'open_id' }] : [],
    },
  };
  return { data, ctx: { chatId: CHAT, messageId, chatType: 'group', scope: 'thread', anchor: ROOT, larkAppId: APP } as RoutingContext };
}

/** What a successful resume leaves behind: the old row active again at its anchor, worker not yet forked. */
function resumeRegisters(): void {
  mocks.resumeSession.mockImplementation(async (sessionId: string) => {
    const session = { ...closedRow(), sessionId, status: 'active', closedAt: undefined };
    const ds = {
      session, worker: null, workerPort: null, workerToken: null, larkAppId: APP, chatId: CHAT,
      chatType: 'group', scope: 'thread', spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: true, workingDir: mocks.dataDir,
    } as unknown as DaemonSession;
    activeSessions.set(sessionKey(ROOT, APP), ds);
    return { ok: true, ds };
  });
}

const replies = (): string[] => mocks.replyMessage.mock.calls.map(call => String(call[2] ?? ''));

function writeFollowBinding(sessionId: string, followThreadEpoch?: string, turnId?: string): void {
  recordBridgeReplyMarker({
    dataDir: mocks.dataDir, sessionId, sentAtMs: 1000, messageId: 'om_external_followed_root',
    deliveryKind: 'detoured_send', content: 'cross-chat', targetChatId: 'oc_external_followed',
    crossChatFollowThread: 'at', followThreadEpoch, turnId,
  });
}

function primeContinuationSource(source: DaemonSession): void {
  source.session.followThreadEpoch = 'epoch-current';
  beginReplyTargetTurn(source, undefined, 'om_origin_human', new Date().toISOString(), {
    senderOpenId: OWNER,
    participants: [{ openId: OWNER, isBot: false }],
    sourceMessageId: 'om_origin_human',
  });
  writeFollowBinding(source.session.sessionId, 'epoch-current', 'om_origin_human');
}

function attachContinuationContext(ctx: RoutingContext, sessionId: string): void {
  ctx.crossChatThreadFollowUp = {
    sourceSessionId: sessionId,
    sourceTurnId: 'om_origin_human',
    sourceChatId: CHAT,
    followedChatId: 'oc_external_followed',
    followedRootMessageId: 'om_external_followed_root',
    scope: 'thread',
    anchor: ROOT,
    followThreadEpoch: 'epoch-current',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mkdirSync(mocks.dataDir, { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([]));
  registerBot({
    larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code',
    allowedUsers: [OWNER, LEAD_OPEN_ID], defaultWorkingDir: mocks.dataDir,
  } as any);
  const bot = getBot(APP);
  bot.resolvedAllowedUsers = [OWNER, LEAD_OPEN_ID];
  bot.botOpenId = APP_OPEN_ID;
  bot.botName = 'Worker';
  activeSessions.clear();
  setActiveSessionsRegistry(activeSessions);
  mocks.closedRows.length = 0;
  mocks.createdSessions.length = 0;
  mocks.getChatMode.mockResolvedValue('topic');
  mocks.resumeSession.mockResolvedValue({ ok: false, error: 'not_found' });
});

afterAll(() => {
  setActiveSessionsRegistry(undefined);
  rmSync(mocks.ownRoot, { recursive: true, force: true });
});

describe('a message in a topic whose session was closed (real route)', () => {
  it('resumes the last closed session instead of creating a new one, and says so', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    const { data, ctx } = event('请补跑 ROW-015', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledWith('sess-old-1', expect.anything());
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))?.session.continuity).toMatchObject({ mode: 'resumed', previousSessionId: 'sess-old-1' });
    expect(replies().some(text => text.includes('sess-old'))).toBe(true);
  });

  it('revalidates read-only substitute admission after continuity restores an unrestricted session', async () => {
    getBot(APP).config.substituteMode = {
      enabled: true, targets: [{ openId: OWNER }], readOnlyTools: true,
    };
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    let restoredContinuity: unknown = 'not-captured';
    mocks.closeSession.mockImplementation(async () => {
      restoredContinuity = activeSessions.get(sessionKey(ROOT, APP))?.session.continuity;
      activeSessions.delete(sessionKey(ROOT, APP));
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    });
    const { data, ctx } = event('继续', 'human');
    ctx.substituteTrigger = { target: { openId: OWNER }, disclosure: 'prefix' };
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.closeSession).toHaveBeenCalledWith('sess-old-1');
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))).toBeUndefined();
    expect(restoredContinuity).toBeUndefined();
    expect(replies().some(text => text.includes('existing_unrestricted_session'))).toBe(true);
  });

  it('rolls back a continuity resume when Bot readonly policy changes during the restore await', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    const register = mocks.resumeSession.getMockImplementation()!;
    mocks.resumeSession.mockImplementation(async (sessionId: string) => {
      const result = await register(sessionId);
      getBot(APP).config.sandbox = 'readonly';
      return result;
    });
    mocks.closeSession.mockImplementation(async () => {
      activeSessions.delete(sessionKey(ROOT, APP));
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    });
    const { data, ctx } = event('继续', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.closeSession).toHaveBeenCalledWith('sess-old-1');
    expect(activeSessions.get(sessionKey(ROOT, APP))).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(replies().some(text => text.includes('bot_readonly_policy_changed'))).toBe(true);
  });

  it('refuses a new-topic /resume from an unrestricted row on a restricted route', async () => {
    getBot(APP).config.sandbox = 'readonly';
    mocks.closedRows.push(closedRow({ rootMessageId: 'om_unrestricted_source', readOnlySessionLane: 'unrestricted' }));
    const { data, ctx } = event('/resume sess-old-1', 'human');
    data.sender.sender_id.open_id = LEAD_OPEN_ID;
    ctx.botReadOnly = { active: true, readOnly: true, lane: 'read-only' };
    ctx.botReadOnlySender = { openId: LEAD_OPEN_ID, senderType: 'user' };
    await handleNewTopic(data, ctx);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    const texts = [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls].map(call => String(call[2] ?? ''));
    expect(texts.some(text => text.includes('bot_readonly_session_lane_mismatch'))).toBe(true);
  });

  it('picks the most recently closed session of this bot in this topic', async () => {
    mocks.closedRows.push(
      closedRow({ sessionId: 'sess-older', closedAt: '2026-11-04T10:00:00.000Z' }),
      closedRow({ sessionId: 'sess-latest', closedAt: '2026-11-05T00:47:55.000Z' }),
      closedRow({ sessionId: 'sess-other-bot', larkAppId: 'someone_else', closedAt: '2026-11-06T00:00:00.000Z' }),
      closedRow({ sessionId: 'sess-other-topic', rootMessageId: 'om_other', closedAt: '2026-11-06T00:00:00.000Z' }),
    );
    resumeRegisters();
    const { data, ctx } = event('继续', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.resumeSession.mock.calls[0]![0]).toBe('sess-latest');
  });

  it('does not bring back a session a human closed: fresh session, reason recorded', async () => {
    mocks.closedRows.push(closedRow({ userClosedAt: '2026-11-04T18:20:27.000Z' }));
    const { data, ctx } = event('新问题', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createdSessions[0].continuity).toMatchObject({ mode: 'fresh-after-close', previousSessionId: 'sess-old-1', reason: 'user_closed' });
    // A plain new session, as any @ in the topic gets: no extra message.
    expect(replies().some(text => text.includes('sess-old'))).toBe(false);
  });

  it('a closed command shell newer than the real conversation is skipped', async () => {
    mocks.closedRows.push(
      closedRow({ sessionId: 'sess-real', closedAt: '2026-11-04T10:00:00.000Z' }),
      closedRow({ sessionId: 'sess-help-shell', cliSessionId: undefined, closedAt: '2026-11-05T09:00:00.000Z' }),
    );
    resumeRegisters();
    const { data, ctx } = event('继续上次的活', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.resumeSession.mock.calls[0]![0]).toBe('sess-real');
  });

  it('a failed continuity notice does not drop the message: the resumed session still gets it', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    mocks.replyMessage.mockRejectedValueOnce(new Error('lark 502'));
    const { data, ctx } = event('请补跑 ROW-015', 'bot');
    await expect(handleThreadReply(data, ctx)).resolves.toBeUndefined();
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(replies().some(text => text.includes('没有送达'))).toBe(false);
  });

  it('@session fresh from a peer bot starts fresh and never reaches the model', async () => {
    mocks.closedRows.push(closedRow());
    const { data, ctx } = event('@session fresh\n独立评审 9c3eec0', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createdSessions[0].continuity).toMatchObject({ mode: 'fresh-requested', previousSessionId: 'sess-old-1' });
    expect(String(mocks.createSession.mock.calls[0]![2])).not.toContain('@session');
  });

  it('the same text from a human is ordinary content: the session is resumed', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    const { data, ctx } = event('@session fresh\n这是正文', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('a failed resume falls back to a fresh session that records why', async () => {
    mocks.closedRows.push(closedRow());
    mocks.resumeSession.mockResolvedValue({ ok: false, error: 'codex_unarchive_failed' });
    const { data, ctx } = event('继续', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createdSessions[0].continuity).toMatchObject({ mode: 'fresh-after-close', reason: 'codex_unarchive_failed' });
    expect(replies().some(text => text.includes('sess-old') && !text.includes('codex_unarchive_failed'))).toBe(true);
  });

  it('@session fresh on a LIVE topic session closes it first, then starts fresh', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    mocks.closeSession.mockImplementation(async () => {
      activeSessions.delete(sessionKey(ROOT, APP));
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    });
    const { data, ctx } = event('@session fresh\n换一件事', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.closeSession).toHaveBeenCalledWith('sess-live', { userClosed: true });
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createdSessions[0].continuity).toMatchObject({ mode: 'fresh-requested', previousSessionId: 'sess-live' });
  });

  it('cross-chat follow-up treats @session fresh as literal and never closes the origin session', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const { data, ctx } = event('@session fresh\n换一件事', 'bot');
    ctx.crossChatThreadFollowUp = {
      sourceSessionId: 'sess-live', sourceChatId: CHAT, followedChatId: 'oc_external_followed',
      followedRootMessageId: 'om_external_followed_root', scope: 'thread', anchor: ROOT,
    };
    writeFollowBinding('sess-live');
    await handleThreadReply(data, ctx);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))?.session.sessionId).toBe('sess-live');
    expect(String(mocks.forkWorker.mock.calls[0]?.[1].content)).toContain('@session fresh');
  });

  it('freezes the source-human continuation on a cross-chat durable follower behind an opening', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-25T00:00:00.000Z') });
    try {
      resumeRegisters();
      await mocks.resumeSession('sess-live');
      mocks.resumeSession.mockClear();
      const source = activeSessions.get(sessionKey(ROOT, APP))!;
      primeContinuationSource(source);
      source.initialStartPending = true;
      source.initialStartClaimToken = 'opening-owned-by-earlier-handler';
      const { data, ctx } = event('长任务完成，请继续', 'bot');
      attachContinuationContext(ctx, 'sess-live');

      await handleThreadReply(data, ctx);

      expect(source.session.queuedActivationTail).toHaveLength(1);
      expect(source.session.queuedActivationTail?.[0]?.cliInput.trustedCaller).toMatchObject({
        requestUserOpenId: LEAD_OPEN_ID,
        senderType: 'bot',
        taskContinuation: {
          openId: OWNER,
          sourceSessionId: 'sess-live',
          sourceTurnId: 'om_origin_human',
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('freezes the source-human continuation when a cross-chat reply becomes a pending-repo opening', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-25T00:00:00.000Z') });
    try {
      resumeRegisters();
      await mocks.resumeSession('sess-live');
      mocks.resumeSession.mockClear();
      const source = activeSessions.get(sessionKey(ROOT, APP))!;
      primeContinuationSource(source);
      source.pendingRepo = true;
      source.pendingPrompt = undefined;
      source.pendingRawInput = undefined;
      source.pendingAttachments = undefined;
      const { data, ctx } = event('选择仓库后继续', 'bot');
      attachContinuationContext(ctx, 'sess-live');

      await handleThreadReply(data, ctx);

      expect(source.pendingTurnId).toBe(ctx.messageId);
      expect(source.pendingTrustedCaller).toMatchObject({
        requestUserOpenId: LEAD_OPEN_ID,
        senderType: 'bot',
        taskContinuation: {
          openId: OWNER,
          sourceSessionId: 'sess-live',
          sourceTurnId: 'om_origin_human',
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('freezes the source-human continuation on a pending-repo follower tail', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-25T00:00:00.000Z') });
    try {
      resumeRegisters();
      await mocks.resumeSession('sess-live');
      mocks.resumeSession.mockClear();
      const source = activeSessions.get(sessionKey(ROOT, APP))!;
      primeContinuationSource(source);
      source.pendingRepo = true;
      source.pendingPrompt = '已有 opening';
      source.pendingTurnId = 'om_existing_opening';
      const { data, ctx } = event('跟在 opening 后继续', 'bot');
      attachContinuationContext(ctx, 'sess-live');

      await handleThreadReply(data, ctx);

      expect(source.session.queuedActivationTail).toHaveLength(1);
      expect(source.session.queuedActivationTail?.[0]?.cliInput.trustedCaller).toMatchObject({
        requestUserOpenId: LEAD_OPEN_ID,
        senderType: 'bot',
        taskContinuation: {
          openId: OWNER,
          sourceSessionId: 'sess-live',
          sourceTurnId: 'om_origin_human',
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a cross-chat follow-up when the source lifecycle changed before admission', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    source.session.followThreadEpoch = 'epoch-new';
    writeFollowBinding('sess-live', 'epoch-old');
    const { data, ctx } = event('stale cross-chat turn', 'bot');
    ctx.crossChatThreadFollowUp = {
      sourceSessionId: 'sess-live', sourceChatId: CHAT, followedChatId: 'oc_external_followed',
      followedRootMessageId: 'om_external_followed_root', scope: 'thread', anchor: ROOT,
      followThreadEpoch: 'epoch-old',
    };
    await handleThreadReply(data, ctx);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.resumeSession).not.toHaveBeenCalled();
  });

  it('keeps an unauthorized reply bot callerless without minting the source-human continuation', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    // The source chat being talk-open must not authorize a stranger in the
    // followed chat. This also catches accidentally authorizing against CHAT.
    getBot(APP).config.allowedChatGroups = [CHAT];
    const { data, ctx } = event('陌生 Bot 回执', 'stranger-bot');
    attachContinuationContext(ctx, 'sess-live');

    await handleThreadReply(data, ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[1]?.trustedCaller).toBeUndefined();
  });

  it('rejects a cross-chat continuation when the followed root was rebound to another source turn', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    source.session.followThreadEpoch = 'epoch-current';
    writeFollowBinding('sess-live', 'epoch-current', 'om_new_source_turn');
    const { data, ctx } = event('stale principal continuation', 'bot');
    ctx.crossChatThreadFollowUp = {
      sourceSessionId: 'sess-live', sourceTurnId: 'om_old_source_turn', sourceChatId: CHAT,
      followedChatId: 'oc_external_followed', followedRootMessageId: 'om_external_followed_root',
      scope: 'thread', anchor: ROOT, followThreadEpoch: 'epoch-current',
    };
    await handleThreadReply(data, ctx);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.resumeSession).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps an in-flight legacy receipt only when enrichment is the same receipt (replace=%s)', async replace => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    source.session.followThreadEpoch = 'epoch-current';
    writeFollowBinding('sess-live', 'epoch-current');
    const expected = resolveCrossChatFollowedThread({
      dataDir: mocks.dataDir, larkAppId: APP, chatId: 'oc_external_followed',
      candidateRootIds: ['om_external_followed_root'], sessions: [source.session],
    });
    expect(expected).not.toBeNull();
    expect(expected?.sourceTurnId).toBeUndefined();
    const { data, ctx } = event('legacy receipt awaiting download', 'bot');
    ctx.crossChatThreadFollowUp = expected!;
    let finishDownload!: (value: { attachments: never[]; needLogin: boolean }) => void;
    mocks.downloadResources.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
    const handling = handleThreadReply(data, ctx);
    await vi.waitFor(() => expect(mocks.downloadResources).toHaveBeenCalled());
    if (replace) {
      recordBridgeReplyMarker({
        dataDir: mocks.dataDir, sessionId: 'sess-live', sentAtMs: 2000,
        messageId: 'om_different_receipt', targetRootMessageId: 'om_external_followed_root',
        deliveryKind: 'detoured_send', content: 'new binding', targetChatId: 'oc_external_followed',
        crossChatFollowThread: 'at', followThreadEpoch: 'epoch-current', turnId: 'om_new_source',
      });
    } else {
      expect(ensureCrossChatFollowThreadAtBinding({
        dataDir: mocks.dataDir, sessionId: 'sess-live', sentAtMs: 2000,
        messageId: 'om_external_followed_root', targetChatId: 'oc_external_followed',
        followThreadEpoch: 'epoch-current', sourceTurnId: 'om_enriched_source',
      })).toBe(true);
    }
    finishDownload({ attachments: [], needLogin: false });
    await handling;
    expect(mocks.forkWorker).toHaveBeenCalledTimes(replace ? 0 : 1);
    if (!replace) expect(mocks.forkWorker.mock.calls[0]?.[1]?.trustedCaller).toBeUndefined();
  });

  it('rejects a cross-chat follow-up when the source closes during attachment download', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    source.session.followThreadEpoch = 'epoch-old';
    writeFollowBinding('sess-live', 'epoch-old');
    let finishDownload!: (value: { attachments: never[]; needLogin: boolean }) => void;
    mocks.downloadResources.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
    const { data, ctx } = event('download waits for lifecycle', 'bot');
    ctx.crossChatThreadFollowUp = {
      sourceSessionId: 'sess-live', sourceChatId: CHAT, followedChatId: 'oc_external_followed',
      followedRootMessageId: 'om_external_followed_root', scope: 'thread', anchor: ROOT,
      followThreadEpoch: 'epoch-old',
    };
    const handling = handleThreadReply(data, ctx);
    await vi.waitFor(() => expect(mocks.downloadResources).toHaveBeenCalled());
    source.session.status = 'closed';
    source.session.followThreadEpoch = 'epoch-new';
    activeSessions.delete(sessionKey(ROOT, APP));
    finishDownload({ attachments: [], needLogin: false });
    await handling;
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(source.session.replyTargets?.[ctx.messageId]?.crossChatOrigin).toBeUndefined();
  });

  it('a refused close keeps the live session handling the message', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    mocks.closeSession.mockResolvedValue({ ok: false, alreadyClosed: false, error: 'remote_cancel_unproven', taskId: 'task-9' });
    const { data, ctx } = event('@session fresh\n换一件事', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(replies().some(text => text.includes('remote_cancel_unproven') && text.includes('task-9'))).toBe(true);
  });

  it('durable primary mode keeps the plain behaviour: no local resume, no local close', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    try {
      const closedTopic = event('请补跑', 'bot');
      await handleThreadReply(closedTopic.data, closedTopic.ctx);
      expect(mocks.resumeSession).not.toHaveBeenCalled();
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(mocks.createdSessions[0].continuity).toBeUndefined();
      expect(replies().some(text => text.includes('sess-old'))).toBe(false);

      vi.clearAllMocks();
      activeSessions.clear();
      resumeRegisters();
      await mocks.resumeSession('sess-live');
      mocks.resumeSession.mockClear();
      const liveTopic = event('@session fresh\n换一件事', 'bot');
      await handleThreadReply(liveTopic.data, liveTopic.ctx);
      expect(mocks.closeSession).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(activeSessions.get(sessionKey(ROOT, APP))?.session.sessionId).toBe('sess-live');
    } finally {
      delete process.env.BOTMUX_COORDINATION_MODE;
    }
  });

  it('a topic with no earlier session is untouched: plain new session, no continuity', async () => {
    const { data, ctx } = event('第一条', 'bot');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createdSessions[0].continuity).toBeUndefined();
  });

  it.each([
    { liveWorker: true },
    { liveWorker: false },
  ])('keeps a continuation behind the principal-lane FIFO (live worker=$liveWorker)', async ({ liveWorker }) => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    source.session.principalLane = { laneId: 'lane-a' } as any;
    source.worker = liveWorker ? { killed: false } as any : null;
    source.workerGeneration = 7;
    source.activeInteractiveTurn = {
      turnId: 'om_lane_a',
      caller: { requestUserOpenId: OWNER, requestLarkAppId: APP, senderType: 'user' },
    };
    source.principalLaneRunningTurn = { turnId: 'om_lane_a', workerGeneration: 7 };
    source.session.principalLaneQueuedTurns = [{
      version: 1, turnId: 'om_lane_b', caller: source.activeInteractiveTurn.caller,
      userPrompt: 'queued B', title: 'queued B', cliInput: { content: 'queued B' },
      createdAt: new Date().toISOString(), dispatchState: 'queued', resume: true,
    }] as any;
    const { data, ctx } = event('continuation C', 'bot');
    attachContinuationContext(ctx, 'sess-live');

    await handleThreadReply(data, ctx);

    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(source.session.principalLaneQueuedTurns.map(turn => turn.turnId)).toEqual(['om_lane_b', ctx.messageId]);
    expect(source.session.principalLaneQueuedTurns[1]?.caller).toMatchObject({
      taskContinuation: { openId: OWNER, sourceSessionId: 'sess-live', sourceTurnId: 'om_origin_human' },
    });
    expect(source.principalLaneRunningTurn).toEqual({ turnId: 'om_lane_a', workerGeneration: 7 });
  });

  it.each([
    { liveWorker: true },
    { liveWorker: false },
  ])('keeps a callerless cross-chat reply in the principal-lane FIFO (live worker=$liveWorker)', async ({ liveWorker }) => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    source.session.principalLane = { laneId: 'lane-a' } as any;
    source.worker = liveWorker ? { killed: false } as any : null;
    source.workerGeneration = 7;
    const caller = { requestUserOpenId: OWNER, requestLarkAppId: APP, senderType: 'user' as const };
    source.activeInteractiveTurn = liveWorker ? { turnId: 'om_lane_a', caller } : undefined;
    source.principalLaneRunningTurn = liveWorker ? { turnId: 'om_lane_a', workerGeneration: 7 } : undefined;
    source.session.principalLaneQueuedTurns = [{
      version: 1, turnId: 'om_lane_b', ...(liveWorker ? { caller } : {}), userPrompt: 'durable B', title: 'durable B',
      cliInput: { content: 'durable B' }, createdAt: new Date().toISOString(),
      dispatchState: 'queued', resume: true,
    }] as any;
    if (!liveWorker) mocks.forkWorker.mockReturnValue(true);
    const { data, ctx } = event('callerless C', 'stranger-bot');
    attachContinuationContext(ctx, 'sess-live');

    await handleThreadReply(data, ctx);

    const queue = source.session.principalLaneQueuedTurns;
    expect(queue.map(turn => turn.turnId)).toEqual(['om_lane_b', ctx.messageId]);
    expect(queue[1]).not.toHaveProperty('caller');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    if (liveWorker) {
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(source.principalLaneRunningTurn).toEqual({ turnId: 'om_lane_a', workerGeneration: 7 });
    } else {
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      expect(mocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_lane_b');
      expect(mocks.forkWorker.mock.calls[0]?.[2]).not.toHaveProperty('trustedCaller');
      expect(source.principalLaneRunningTurn).toEqual({ turnId: 'om_lane_b', workerGeneration: 7 });
      expect(source.activeInteractiveTurn).toBeUndefined();
      expect(queue.map(turn => turn.dispatchState)).toEqual(['attempting', 'queued']);
    }
  });

  it('withholds continuation when receipt-bot authorization is revoked during source-principal resolution', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    source.worker = { killed: false } as any;
    let finishUnion!: (value: string | null) => void;
    mocks.resolveMessageSenderUnionId.mockImplementationOnce(() => new Promise(resolve => { finishUnion = resolve; }));
    const { data, ctx } = event('revoke while constructing', 'bot');
    attachContinuationContext(ctx, 'sess-live');
    const { evaluateBotTalk } = await import('../src/im/lark/event-dispatcher.js');
    expect(evaluateBotTalk(APP, 'oc_external_followed', LEAD_OPEN_ID).allowed).toBe(true);

    const handling = handleThreadReply(data, ctx);
    await vi.waitFor(() => expect(mocks.resolveMessageSenderUnionId).toHaveBeenCalledWith(APP, 'om_origin_human'));
    getBot(APP).resolvedAllowedUsers = [OWNER];
    (getBot(APP).config as any).allowedUsers = [OWNER];
    expect(evaluateBotTalk(APP, 'oc_external_followed', LEAD_OPEN_ID).allowed).toBe(false);
    finishUnion(null);
    await handling;

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(mocks.sendWorkerInput.mock.calls[0]?.[3]).not.toHaveProperty('trustedCaller');
  });

  it('rolls back a lane enqueue that could not be persisted so ingress retry can save it', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    source.session.principalLane = { laneId: 'lane-a' } as any;
    source.worker = { killed: false } as any;
    source.workerGeneration = 7;
    const caller = { requestUserOpenId: OWNER, requestLarkAppId: APP, senderType: 'user' as const };
    source.activeInteractiveTurn = { turnId: 'om_lane_a', caller };
    source.principalLaneRunningTurn = { turnId: 'om_lane_a', workerGeneration: 7 };
    source.session.principalLaneQueuedTurns = [{
      version: 1, turnId: 'om_lane_b', caller, userPrompt: 'durable B', title: 'durable B',
      cliInput: { content: 'durable B' }, createdAt: new Date().toISOString(),
      dispatchState: 'queued', resume: true,
    }] as any;
    let injected = false;
    mocks.updateSession.mockImplementation((session: any) => {
      if (!injected && (session.principalLaneQueuedTurns?.length ?? 0) > 1) {
        injected = true;
        throw new Error('injected enqueue persistence failure');
      }
    });
    const { data, ctx } = event('continuation C', 'bot');
    attachContinuationContext(ctx, 'sess-live');

    const firstError = await handleThreadReply(data, ctx).then(() => undefined, error => error);
    expect(String(firstError)).toContain('injected enqueue persistence failure');
    expect(source.session.principalLaneQueuedTurns.map(turn => turn.turnId)).toEqual(['om_lane_b']);

    await handleThreadReply(data, ctx);

    expect(source.session.principalLaneQueuedTurns.map(turn => turn.turnId)).toEqual(['om_lane_b', ctx.messageId]);
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('requeues a pre-IPC attempting head when its marker cannot be persisted', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const source = activeSessions.get(sessionKey(ROOT, APP))!;
    primeContinuationSource(source);
    source.session.principalLane = { laneId: 'lane-a' } as any;
    source.worker = null;
    source.workerGeneration = 7;
    const caller = { requestUserOpenId: OWNER, requestLarkAppId: APP, senderType: 'user' as const };
    source.session.principalLaneQueuedTurns = [{
      version: 1, turnId: 'om_lane_b', caller, userPrompt: 'durable B', title: 'durable B',
      cliInput: { content: 'durable B' }, createdAt: new Date().toISOString(),
      dispatchState: 'queued', resume: true,
    }] as any;
    let injected = false;
    mocks.updateSession.mockImplementation((session: any) => {
      if (!injected && session.principalLaneQueuedTurns?.[0]?.dispatchState === 'attempting') {
        injected = true;
        throw new Error('injected attempting persistence failure');
      }
    });
    const { data, ctx } = event('continuation behind B', 'bot');
    attachContinuationContext(ctx, 'sess-live');

    await handleThreadReply(data, ctx);

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(source.session.principalLaneQueuedTurns[0]).toMatchObject({ turnId: 'om_lane_b', dispatchState: 'queued' });
    expect(source.principalLaneDispatchRetry?.turnId).toBe('om_lane_b');

    const { __testOnly_driveNextPrincipalLaneTurn: drive } = await import('../src/daemon.js');
    mocks.forkWorker.mockReturnValue(true);
    expect(drive(source)).toBe(true);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_lane_b');
    expect(source.principalLaneRunningTurn).toEqual({ turnId: 'om_lane_b', workerGeneration: 7 });
    expect(source.principalLaneDispatchRetry).toBeUndefined();
  });
});

describe('gate order: continuity side effects only happen for messages this bot would handle (real route)', () => {
  /** Another bot's live session on the same topic anchor. */
  function otherBotOwnsAnchor(): void {
    activeSessions.set(sessionKey(ROOT, 'topic_cont_other_app'), {
      session: { sessionId: 'sess-other-bot-live', chatId: CHAT, rootMessageId: ROOT, title: 't', status: 'active', createdAt: new Date().toISOString() },
      worker: null, larkAppId: 'topic_cont_other_app', chatId: CHAT, chatType: 'group', scope: 'thread',
    } as unknown as DaemonSession);
  }
  const noSideEffects = (): void => {
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(replies()).toEqual([]);
  };

  it('another bot owns the anchor and the human message does not @ this bot: no resume, no close, no reply', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    otherBotOwnsAnchor();
    const { data, ctx } = event('随便聊聊', 'human', { mentionWorker: false });
    await handleThreadReply(data, ctx);
    noSideEffects();
    expect(activeSessions.get(sessionKey(ROOT, APP))).toBeUndefined();
  });

  it('same anchor ownership, `@session fresh` from a bot that does not @ this bot: nothing happens', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    otherBotOwnsAnchor();
    const { data, ctx } = event('@session fresh\n独立评审', 'bot', { mentionWorker: false });
    await handleThreadReply(data, ctx);
    noSideEffects();
  });

  it('a non-allowed bot sending `@session fresh` cannot close the live session', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const { data, ctx } = event('@session fresh\n换一件事', 'stranger-bot');
    await handleThreadReply(data, ctx);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))?.session.sessionId).toBe('sess-live');
  });

  it('with acceptSlashFromBots off, even an allowed peer bot cannot close the live session with `@session fresh`', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    (getBot(APP).config as any).acceptSlashFromBots = false;
    try {
      const { data, ctx } = event('@session fresh\n换一件事', 'bot');
      await handleThreadReply(data, ctx);
    } finally {
      delete (getBot(APP).config as any).acceptSlashFromBots;
    }
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))?.session.sessionId).toBe('sess-live');
  });

  it('with acceptSlashFromBots off the directive is not consumed: a closed session is still resumed', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    (getBot(APP).config as any).acceptSlashFromBots = false;
    try {
      const { data, ctx } = event('@session fresh\n正文', 'bot');
      await handleThreadReply(data, ctx);
    } finally {
      delete (getBot(APP).config as any).acceptSlashFromBots;
    }
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('quota/talk gate denies (sender not allowed): no resume, no replies, no new session', async () => {
    mocks.closedRows.push(closedRow());
    resumeRegisters();
    const { data, ctx } = event('请补跑', 'stranger-human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(replies().some(text => text.includes('sess-old'))).toBe(false);
  });

  it('quota/talk gate denies `@session fresh` on a live session: nothing closed', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    mocks.resumeSession.mockClear();
    const { data, ctx } = event('@session fresh\n换一件事', 'stranger-human');
    await handleThreadReply(data, ctx);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(activeSessions.get(sessionKey(ROOT, APP))?.session.sessionId).toBe('sess-live');
  });
});

describe.each(['claude-code', 'codex'] as const)('message listener admission to an existing chat session (real route, %s)', cliId => {
  const gateScript = `${mocks.ownRoot}/listener-gate.mjs`;
  const gateSeen = `${mocks.ownRoot}/listener-gate-seen.json`;

  afterEach(() => {
    delete process.env.BOTMUX_HOOKS_JSON;
    rmSync(gateScript, { force: true });
    rmSync(gateSeen, { force: true });
  });

  function installListenerGate(decision: 'allow' | 'deny'): void {
    writeFileSync(gateScript, `
      import { writeFileSync } from 'node:fs';
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => {
        writeFileSync(${JSON.stringify(gateSeen)}, input);
        console.log(JSON.stringify({ decision: ${JSON.stringify(decision)} }));
      });
    `);
    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([{
      event: 'prompt.submit', mode: 'sync', command: `${process.execPath} ${gateScript}`, timeoutMs: 5000,
    }]);
  }

  function listenerReply(live: boolean, matched = true) {
    getBot(APP).config.cliId = cliId;
    const source = {
      session: { ...closedRow(), cliId, status: 'active', closedAt: undefined, scope: 'chat' },
      worker: live ? { killed: false, send: vi.fn() } : null,
      workerPort: null, workerToken: null, larkAppId: APP, chatId: CHAT,
      chatType: 'group', scope: 'chat', spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: true, workingDir: mocks.dataDir,
    } as unknown as DaemonSession;
    activeSessions.set(sessionKey(CHAT, APP), source);
    mocks.getChatMode.mockResolvedValue('group');
    const { data, ctx } = event('P1 alert: disk full', 'stranger-bot', { mentionWorker: false });
    delete data.message.root_id;
    delete data.message.thread_id;
    ctx.scope = 'chat';
    ctx.anchor = CHAT;
    if (matched) ctx.messageListener = {
      name: 'P1 alerts', prompt: 'Investigate matching alerts.', replyMode: 'chat',
      sourceMessageId: ctx.messageId, messageText: 'P1 alert: disk full',
      msgType: 'text', senderType: 'bot', senderOpenId: data.sender.sender_id.open_id,
    };
    return { data, ctx, source };
  }

  it.each([true, false])('delivers an authorized listener match from a non-allowlisted bot (live=%s)', async live => {
    installListenerGate('allow');
    const { data, ctx, source } = listenerReply(live);

    await handleThreadReply(data, ctx);

    const delivery = live ? mocks.sendWorkerInput : mocks.forkWorker;
    expect(delivery).toHaveBeenCalledTimes(1);
    expect(delivery.mock.calls[0]?.[0]).toBe(source);
    expect(delivery.mock.calls[0]?.[1]?.content).toContain('<message_listener>');
    expect(delivery.mock.calls[0]?.[1]?.content).toContain('P1 alert: disk full');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(gateSeen, 'utf8'))).toMatchObject({
      event: 'prompt.submit', talkReason: 'messageListener', messageId: ctx.messageId,
      senderOpenId: 'ou_topic_cont_stranger_bot', botSender: true,
    });
  });

  it.each([true, false])('still rejects the same bot without a listener match (live=%s)', async live => {
    installListenerGate('allow');
    const { data, ctx } = listenerReply(live, false);

    await handleThreadReply(data, ctx);

    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(existsSync(gateSeen)).toBe(false);
  });

  it.each([true, false])('honors prompt safety denial before delivery or cold start (live=%s)', async live => {
    installListenerGate('deny');
    const { data, ctx } = listenerReply(live);
    data.message.message_type = 'image';
    data.message.content = JSON.stringify({ image_key: 'img_listener_attachment' });
    ctx.messageListener!.msgType = 'image';
    ctx.messageListener!.messageText = '[image]';

    await handleThreadReply(data, ctx);

    expect(JSON.parse(readFileSync(gateSeen, 'utf8'))).toMatchObject({
      event: 'prompt.submit', talkReason: 'messageListener', messageId: ctx.messageId,
      attachments: [{ type: 'image', name: 'img_listener_attachment.jpg' }],
    });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.downloadResources).not.toHaveBeenCalled();
  });
});

describe('a topic whose session a person rotated away (real route)', () => {
  const HANDOFF = 'step 3 of 5 done; next: verify the export job';
  const SENDER = LEAD_OPEN_ID;
  const rotation = (extra: Record<string, unknown> = {}) => ({
    id: 'rot-1', state: 'confirmed', handoff: HANDOFF, requestedAt: 1, confirmedBy: OWNER, confirmedAt: 2, ...extra,
  });
  const fromSender = (text: string) => {
    const next = event(text, 'human');
    next.data.sender.sender_id.open_id = SENDER;
    return next;
  };
  const prompt = () => String(mocks.forkWorker.mock.calls[0]?.[1]?.content ?? '');
  const live = () => activeSessions.get(sessionKey(ROOT, APP));

  it.each(['group', 'p2p'] as const)('loads the handoff when the real %s dispatcher finds no active owner after rotation', async chatType => {
    const picked = `${mocks.dataDir}/picked-repo`;
    mkdirSync(picked, { recursive: true });
    mocks.closedRows.push(closedRow({
      rotation: rotation(), userClosedAt: '2026-11-04T18:20:27.000Z',
      workingDir: picked, workingDirSource: 'pinned',
    }));
    const { data, ctx } = fromSender('continue through production dispatch');
    data.message.chat_type = chatType;
    ctx.chatType = chatType;

    await dispatchHumanMessage(APP, {
      handleNewTopic,
      handleThreadReply,
      isSessionOwner: (anchor, appId) => activeSessions.has(sessionKey(anchor, appId)),
    }, { data, ctx, ownsSession: false }, 0);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain(HANDOFF);
    expect(prompt()).toContain('continue through production dispatch');
    expect(live()?.workingDir).toBe(picked);
    expect(live()?.session.ownerOpenId).toBe(SENDER);
  });

  it('does not load the handoff into an automatic listener dispatched after rotation', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    const { data, ctx } = fromSender('automatic listener event');
    ctx.messageListener = {
      name: 'rotation listener probe', prompt: 'Investigate the listener event.', replyMode: 'thread',
      sourceMessageId: ctx.messageId, messageText: 'automatic listener event',
      msgType: 'text', senderType: 'user', senderOpenId: SENDER,
    };

    await dispatchHumanMessage(APP, {
      handleNewTopic,
      handleThreadReply,
      isSessionOwner: (anchor, appId) => activeSessions.has(sessionKey(anchor, appId)),
    }, { data, ctx, ownsSession: false }, 0);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain('<message_listener>');
    expect(prompt()).not.toContain(HANDOFF);
    // External triggers retain their legacy new-topic route rather than being
    // recorded as the person’s rotated successor.
    expect(live()?.session.continuity).toBeUndefined();
  });

  it('does not load the handoff into a listener turn on a pre-created unopened session', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    const command = event('/cd', 'human');
    await handleThreadReply(command.data, command.ctx);
    expect(live()).toBeDefined();
    const { data, ctx } = fromSender('automatic listener follow-up');
    ctx.messageListener = {
      name: 'rotation listener probe', prompt: 'Investigate the listener event.', replyMode: 'thread',
      sourceMessageId: ctx.messageId, messageText: 'automatic listener follow-up',
      msgType: 'text', senderType: 'user', senderOpenId: SENDER,
    };

    await handleThreadReply(data, ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain('<message_listener>');
    expect(prompt()).not.toContain(HANDOFF);
  });

  it('loads the handoff on the first real message after /repo empty-starts a live worker', async () => {
    const picked = `${mocks.dataDir}/picked-repo`;
    mkdirSync(picked, { recursive: true });
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    mocks.forkWorker.mockImplementation((ds: DaemonSession) => {
      ds.worker = { killed: false } as any;
      return undefined;
    });
    const command = fromSender(`/repo ${picked}`);
    await handleThreadReply(command.data, command.ctx);
    expect(live()?.session.initialUserTurnPending).toBe(true);
    expect(live()?.worker).toMatchObject({ killed: false });

    const { data, ctx } = fromSender('continue after repo selection');
    await handleThreadReply(data, ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const input = mocks.sendWorkerInput.mock.calls[0]?.[1];
    expect(input?.content).toContain(HANDOFF);
    expect(input?.content).toContain('continue after repo selection');
  });

  it('opens a new session with the handoff, as the person who sent the message', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation(), userClosedAt: '2026-11-04T18:20:27.000Z' }));
    const { data, ctx } = fromSender('continue with the task');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain(HANDOFF);
    expect(prompt()).toContain('continue with the task');
    expect(live()?.session).toMatchObject({
      ownerOpenId: SENDER, lastCallerOpenId: SENDER,
      continuity: { mode: 'fresh-after-close', previousSessionId: 'sess-old-1', reason: 'rotated' },
    });
  });

  it('does not resume when the daemon died between the close and its userClosedAt stamp', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    resumeRegisters();
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).not.toHaveBeenCalled();
    expect(prompt()).toContain(HANDOFF);
  });

  it('an unconfirmed request changes nothing: the closed session is resumed without the handoff', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation({ state: 'pending' }) }));
    resumeRegisters();
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.resumeSession).toHaveBeenCalledTimes(1);
    expect(prompt()).not.toContain(HANDOFF);
  });

  it('closing a session by hand while its card is unanswered does not load the unconfirmed handoff', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation({ state: 'pending' }), userClosedAt: '2026-11-04T18:20:27.000Z' }));
    const { data, ctx } = event('something new', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(prompt()).not.toContain(HANDOFF);
  });

  it('continues in the directory the old session was working in', async () => {
    const picked = `${mocks.dataDir}/picked-repo`;
    mkdirSync(picked, { recursive: true });
    mocks.closedRows.push(closedRow({ rotation: rotation(), workingDir: picked, workingDirSource: 'pinned' }));
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    expect(live()?.workingDir).toBe(picked);
  });

  it.each(['/status', '/help', '/role', '/oncall status', '/schedule list'])('%s sent first opens no session: the next message does, as its own sender and in the old directory', async text => {
    const picked = `${mocks.dataDir}/picked-repo`;
    mkdirSync(picked, { recursive: true });
    mocks.closedRows.push(closedRow({ rotation: rotation(), workingDir: picked, workingDirSource: 'pinned' }));
    const command = event(text, 'human');
    await handleThreadReply(command.data, command.ctx);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(live()).toBeUndefined();
    // The command still answers, using the chat it was sent in.
    expect(replies().length).toBeGreaterThan(0);
    for (const key of ['role.no_chat', 'cmd.oncall.need_group']) expect(replies().join()).not.toContain(tr(key));

    const { data, ctx } = fromSender('continue');
    await handleThreadReply(data, ctx);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain(HANDOFF);
    expect(live()?.session.ownerOpenId).toBe(SENDER);
    expect(live()?.workingDir).toBe(picked);
  });

  it('a command that needs a session still opens one, in the old directory and with the handoff kept', async () => {
    const picked = `${mocks.dataDir}/picked-repo`;
    mkdirSync(picked, { recursive: true });
    mocks.closedRows.push(closedRow({ rotation: rotation(), workingDir: picked, workingDirSource: 'pinned' }));
    const command = event('/cd', 'human');
    await handleThreadReply(command.data, command.ctx);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(live()?.workingDir).toBe(picked);
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).toContain(HANDOFF);
  });

  it('without a confirmed rotation a slash command opens its session as before', async () => {
    mocks.closedRows.push(closedRow({ rotation: rotation({ state: 'pending' }) }));
    const command = event('/status', 'human');
    await handleThreadReply(command.data, command.ctx);
    expect(live()).toBeDefined();
  });

  it('once the new session has history, a later session no longer loads the old handoff', async () => {
    mocks.closedRows.push(
      closedRow({ rotation: rotation() }),
      closedRow({ sessionId: 'sess-successor', closedAt: '2026-11-05T09:00:00.000Z', userClosedAt: '2026-11-05T09:00:00.000Z' }),
    );
    const { data, ctx } = event('something else', 'human');
    await handleThreadReply(data, ctx);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(prompt()).not.toContain(HANDOFF);
  });

  it('a substitute turn, which answers outsiders, never receives the handoff', async () => {
    getBot(APP).config.substituteMode = { enabled: true, targets: [{ openId: OWNER }] };
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    const { data, ctx } = event('hello', 'human');
    ctx.substituteTrigger = { target: { openId: OWNER }, disclosure: 'prefix' };
    await handleThreadReply(data, ctx);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(prompt()).not.toContain(HANDOFF);
  });

  it('zero prompt injection still delivers the confirmed handoff, structured Codex input included', async () => {
    Object.assign(getBot(APP).config, { promptInjection: 'none', cliId: 'codex', codexRpcInput: true, backendType: 'tmux' });
    const create = mocks.createSession.getMockImplementation()!;
    // The store freezes the bot's mode on the row it creates.
    mocks.createSession.mockImplementationOnce((...args: Parameters<typeof create>) => Object.assign(create(...args), { promptInjection: 'none' }));
    mocks.closedRows.push(closedRow({ rotation: rotation() }));
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    const input = mocks.forkWorker.mock.calls[0]?.[1];
    expect(input?.content).toContain(HANDOFF);
    expect(input?.content).not.toContain('<user_message>');
    expect(input?.codexAppInput?.text).toContain(HANDOFF);
  });


  it('closes only after the running turn settles, without sending the old session any input', async () => {
    resumeRegisters();
    await mocks.resumeSession('sess-live');
    const ds = live()!;
    ds.worker = { killed: false, connected: true, send: vi.fn() } as any;
    Object.assign(ds, { workerReady: true, lastScreenStatus: 'working' });
    ds.session.rotation = rotation({ confirmedAt: Date.now() }) as any;
    mocks.closeSession.mockImplementation(async () => {
      activeSessions.delete(sessionKey(ROOT, APP));
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    });
    await sessionRotation.sweep();
    expect(mocks.closeSession).not.toHaveBeenCalled();

    ds.lastScreenStatus = 'idle';
    const delivered = beginFinalOutputDelivery(ds, 'turn-1');
    await sessionRotation.sweep();
    expect(mocks.closeSession).not.toHaveBeenCalled();

    delivered();
    await sessionRotation.sweep();
    expect(mocks.closeSession).toHaveBeenCalledTimes(1);
    expect(mocks.closeSession).toHaveBeenCalledWith('sess-live', { userClosed: true });
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect((ds.worker as any).send).not.toHaveBeenCalled();
  });
});

describe('public conversation at the model boundary', () => {
  function enable() {
    Object.assign(getBot(APP).config, { cliId: 'codex-app', codexAppPublicConversation: true });
    vi.spyOn(substituteRuntime, 'resolveEffectiveSubstituteMode').mockReturnValue({
      enabled: true, targets: [], personalSubstitute: { transport: 'platform' },
    } as any);
    vi.spyOn(larkClient, 'getChatRoutingFacts').mockResolvedValue({ mode: 'group', external: false } as any);
    return vi.spyOn(historyReader, 'publicConversation').mockResolvedValue({
      body: 'PUBLIC_HISTORY_MARKER\n', images: [{ type: 'image', name: 'history.jpg', path: mocks.dataDir + '/history.jpg' }],
    });
  }
  afterEach(() => vi.restoreAllMocks());

  it.each(['new', 'thread'])('supplies history once in default legacy input (%s)', async route => {
    const read = enable();
    const { data, ctx } = event('continue', 'human');
    await (route === 'new' ? handleNewTopic : handleThreadReply)(data, ctx);
    expect(read).toHaveBeenCalledOnce();
    expect(mocks.forkWorker.mock.calls[0]?.[1].content.match(/PUBLIC_HISTORY_MARKER/g)).toHaveLength(1);
  });

  it('leaves setup-only topic headers idle', async () => {
    const read = enable();
    const { data, ctx } = event('/t /repo ' + mocks.dataDir, 'human');
    delete data.message.root_id;
    delete data.message.thread_id;
    ctx.anchor = ctx.messageId;
    await handleNewTopic(data, ctx);
    expect(read).not.toHaveBeenCalled();
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
  });

  it('checks the selected entry CLI before reading', async () => {
    const read = enable();
    vi.spyOn(entryAgent, 'feishuMentionLaunchSnapshot').mockReturnValue({ cliId: 'qodercli' } as any);
    const { data, ctx } = event('continue', 'human');
    await handleThreadReply(data, ctx);
    expect(read).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledWith(CHAT, ROOT, expect.any(String), 'group', undefined,
      expect.objectContaining({ cliLaunchSnapshot: { cliId: 'qodercli' } }));
  });

  it.each(['read', 'registration', 'revoked', 'read-timeout', 'registration-timeout'])('rechecks history when another owner wins (%s)', async timing => {
    const read = enable();
    const registerWinner = () => {
      if (timing === 'revoked') getBot(APP).config.codexAppPublicConversation = false;
      const session = { ...closedRow(), sessionId: 'winner', status: 'active', cliId: 'codex-app', closedAt: undefined };
      activeSessions.set(sessionKey(ROOT, APP), {
        session, worker: null, workerPort: null, workerToken: null, larkAppId: APP, chatId: CHAT,
        chatType: 'group', scope: 'thread', spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
        hasHistory: true, workingDir: mocks.dataDir,
      } as unknown as DaemonSession);
    };
    if (timing.startsWith('read')) {
      const original = read.getMockImplementation()!;
      read.mockImplementationOnce(async (...args) => {
        registerWinner();
        return original(...args);
      });
    } else mocks.updateSession.mockImplementationOnce(registerWinner);
    const { data, ctx } = event('continue', 'human');
    const timeout = timing.endsWith('-timeout');
    if (timeout) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const started = Promise.withResolvers<void>();
        vi.mocked(larkClient.getChatRoutingFacts).mockImplementationOnce(() => {
          started.resolve();
          return new Promise(() => {});
        });
        const reply = handleThreadReply(data, ctx);
        await started.promise;
        await vi.advanceTimersByTimeAsync(8000);
        await reply;
      } finally {
        vi.useRealTimers();
      }
    } else await handleThreadReply(data, ctx);
    expect(read).toHaveBeenCalledOnce();
    expect(mocks.forkWorker.mock.calls[0]?.[0].session.sessionId).toBe('winner');
    const content = mocks.forkWorker.mock.calls[0]?.[1].content;
    if (timing === 'revoked' || timeout) {
      expect(content).toContain('continue');
      expect(content).not.toMatch(/PUBLIC_HISTORY_MARKER|history\.jpg/);
      return;
    }
    expect(content.match(/PUBLIC_HISTORY_MARKER/g)).toHaveLength(1);
    expect(content.match(/\/history\.jpg/g)).toHaveLength(1);
  });
});
