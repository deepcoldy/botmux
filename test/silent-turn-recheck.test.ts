/**
 * silentTurnRecheck：真人直接发给本 bot 的一轮以 BOTMUX_NOTHING_TO_SEND 静默收尾时，
 * 让模型再看一遍那条消息，只补一次。
 *
 * 驱动真实的 handleNewTopic / handleThreadReply（forkWorker 换成 fake worker），再把
 * fake worker 接到真实的 worker-pool IPC 处理器上发 turn_terminal；断言看 fake worker
 * 实际收到的输入和发进话题的回执。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-silent-recheck-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    sessions,
    getChatMode: vi.fn(async () => 'group' as const),
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => {
      const session = {
        sessionId: `sess-silent-recheck-${++seq}`,
        chatId, rootMessageId, title, status: 'active' as const,
        createdAt: new Date().toISOString(), chatType,
      };
      sessions.set(session.sessionId, session);
      return session;
    }),
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessionsStrict: vi.fn(() => [...sessions.values()]),
    forkWorker: vi.fn(),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })),
}));

vi.mock('../src/im/lark/client.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/client.js'),
  replyMessage: vi.fn(async () => 'om_reply'),
  sendMessage: vi.fn(async () => 'om_top'),
  addReaction: vi.fn(async () => 'reaction_received'),
  getChatMode: mocks.getChatMode,
  getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
}));

vi.mock('../src/services/session-store.js', async () => ({
  ...await vi.importActual<any>('../src/services/session-store.js'),
  createSession: mocks.createSession,
  updateSession: mocks.updateSession,
  getSession: mocks.getSession,
  getOwnedSession: mocks.getSession,
  listSessionsStrict: mocks.listSessionsStrict,
  closeSession: vi.fn(),
}));

vi.mock('../src/core/worker-pool.js', async () => ({
  ...await vi.importActual<any>('../src/core/worker-pool.js'),
  forkWorker: mocks.forkWorker,
}));

vi.mock('../src/core/session-manager.js', async () => ({
  ...await vi.importActual<any>('../src/core/session-manager.js'),
  getAvailableBots: vi.fn(async () => []),
  downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
}));

vi.mock('../src/im/lark/identity-cache.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/identity-cache.js'),
  resolveSender: vi.fn(async (_app: string, openId?: string, type?: string) => (
    openId ? { openId, type: type === 'app' || type === 'bot' ? 'bot' : 'user' } : undefined
  )),
  getIdentity: vi.fn(() => ({ name: '小明' })),
}));

vi.mock('../src/services/readonly-task-continuation.js', async () => {
  const actual = await vi.importActual<any>('../src/services/readonly-task-continuation.js');
  return { ...actual, readonlyTaskContinuationHandlesTerminal: vi.fn(actual.readonlyTaskContinuationHandlesTerminal) };
});

const personal = vi.hoisted(() => ({ config: undefined as any }));
vi.mock('../src/global-config.js', async () => {
  const actual = await vi.importActual<any>('../src/global-config.js');
  return { ...actual, readGlobalConfig: (...args: any[]) => ({
    ...actual.readGlobalConfig(...args), ...(personal.config ? { personalSubstitute: personal.config } : {}),
  }) };
});

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { getBot, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';
import {
  initWorkerPool,
  admitQueuedActivationTail,
  interruptCodexAppTurn,
  recordTurnExplicitMention,
  sendWorkerSessionInput,
  setActiveSessionsRegistry,
  stopActiveWorkerTurn,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { readonlyTaskContinuationHandlesTerminal } from '../src/services/readonly-task-continuation.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import { createPersonalSubstituteInboundDelivery, PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import { resolveEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { evaluateMessageListener } from '../src/services/message-listener.js';
import { recheckSilentTurn } from '../src/core/silent-turn-recheck.js';
import { pickTurnReplyTarget } from '../src/core/reply-target.js';
import { config as liveConfig } from '../src/config.js';
import { sessionIdentityPath } from '../src/core/cli-identity.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { noteSessionPrincipal, sessionPrincipalOpenId } from '../src/core/session-principal.js';
import { publishTurnCliIdentity } from '../src/core/turn-cli-identity.js';
import { allowsPersonalIdentityForTurn, isPersonActorTurnId, isRunAsTurnId, isUnattendedIdentityTurnId } from '../src/core/workflow-event-turn.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { findConfigField } from '../src/services/bot-config-store.js';
import { t as tr, localeForBot } from '../src/i18n/index.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

const APP = 'cli_silent_recheck';
const BOT_OPEN_ID = 'ou_silent_recheck_bot';
const CHAT = 'oc_silent_recheck_chat';
const OWNER = 'ou_silent_recheck_owner';
const OTHER = 'ou_silent_recheck_other';
const ROOT = 'om_recheck_root';
const recheckId = (turnId: string) => `bmx-silent-recheck:${turnId}`;

const sessionReplyMock = vi.fn(async (..._args: any[]) => 'om_receipt');
const forks: Array<{ ds: DaemonSession; turnId?: string }> = [];

type Mention = 'bot' | 'other' | 'none';
function event(messageId: string, mention: Mention, extra: { sender?: string; senderType?: string; chatType?: 'group' | 'p2p' } = {}): any {
  const target = mention === 'bot' ? BOT_OPEN_ID : OTHER;
  return {
    sender: { sender_id: { open_id: extra.sender ?? OWNER }, sender_type: extra.senderType ?? 'user' },
    message: {
      message_id: messageId,
      chat_id: CHAT,
      chat_type: extra.chatType ?? 'group',
      message_type: 'text',
      content: JSON.stringify({ text: mention === 'none' ? '这个数对吗' : '@_user_1 这个数对吗' }),
      ...(mention === 'none' ? {} : {
        mentions: [{ key: '@_user_1', name: '成员', id: { open_id: target, union_id: 'on_x', user_id: '' }, tenant_key: 'tenant' }],
      }),
      ...(messageId === ROOT ? {} : { root_id: ROOT, thread_id: 'omt_recheck' }),
      create_time: String(Date.now()),
    },
  };
}

function ctx(messageId: string, extra: Record<string, unknown> = {}): any {
  return { chatId: CHAT, messageId, chatType: 'group', scope: 'thread', anchor: ROOT, larkAppId: APP, ...extra };
}

/** 开一个话题会话，首轮已经收尾，等着接追问。 */
async function openTopic(opts: { chatType?: 'group' | 'p2p' } = {}): Promise<DaemonSession> {
  await handleNewTopic(event(ROOT, 'bot', opts), ctx(ROOT, opts));
  return readyFork();
}

/** 把刚起的那个会话接到真实的 IPC 处理器上。 */
function readyFork(): DaemonSession {
  expect(forks).toHaveLength(1);
  const { ds } = forks[0]!;
  initWorkerPool({
    sessionReply: sessionReplyMock,
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
    prepareRawInputTurn: vi.fn(async () => {}),
    onTurnTerminal: (session: DaemonSession, terminal: { turnId: string }) => {
      if (session.activeInteractiveTurn?.turnId === terminal.turnId) session.activeInteractiveTurn = undefined;
    },
  } as any);
  setActiveSessionsRegistry(activeSessions);
  __testOnly_setupWorkerHandlers(ds, ds.worker as any);
  ds.cliReady = true;
  ds.hasHistory = true;
  ds.workerReady = true;
  ds.activeInteractiveTurn = undefined;
  ds.turnExplicitMentions = undefined;
  return ds;
}

/** 同一个会话装整个聊天（私聊、共用会话的群），话题之外的每条消息都没有话题根。 */
async function openChat(chatType: 'group' | 'p2p'): Promise<DaemonSession> {
  await handleNewTopic(event(ROOT, 'bot', { chatType }), chatCtx(ROOT, chatType));
  return readyFork();
}
function chatCtx(messageId: string, chatType: 'group' | 'p2p', extra: Record<string, unknown> = {}): any {
  return ctx(messageId, { scope: 'chat', anchor: CHAT, chatType, senderOpenId: OWNER, ...(chatType === 'group' ? { regularGroupTopLevel: true } : {}), ...extra });
}
function topLevel(messageId: string, mention: Mention, chatType: 'group' | 'p2p'): any {
  const data = event(messageId, mention, { chatType });
  delete data.message.root_id;
  delete data.message.thread_id;
  return data;
}

async function say(ds: DaemonSession, messageId: string, mention: Mention, extra: Parameters<typeof event>[2] = {}): Promise<void> {
  await handleThreadReply(event(messageId, mention, extra), ctx(messageId, { senderOpenId: extra.sender ?? OWNER, chatType: extra.chatType ?? 'group' }));
  expect(inputs(ds)).toContain(messageId);
}

async function terminal(ds: DaemonSession, turnId: string, extra: Record<string, unknown> = {}): Promise<void> {
  const msg = {
    type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
    status: 'completed', outputDisposition: 'nothing_to_send', ...extra,
  };
  const worker = ds.worker as unknown as EventEmitter;
  await Promise.all(worker.listeners('message').map(listener => listener.call(worker, msg)));
  await new Promise(resolve => setTimeout(resolve, 20));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function installPrepare(ds: DaemonSession, prepare: (turnId: string) => Promise<void>) {
  const raw = vi.fn((_ds: DaemonSession, turnId: string) => prepare(turnId));
  initWorkerPool({
    sessionReply: sessionReplyMock, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1,
    closeSession: vi.fn(), prepareRawInputTurn: raw,
    onTurnTerminal: () => { ds.activeInteractiveTurn = undefined; },
  } as any);
  setActiveSessionsRegistry(activeSessions);
  return raw;
}

function sent(ds: DaemonSession): any[] {
  return ((ds.worker as any).send as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0]);
}
function inputs(ds: DaemonSession): string[] {
  return sent(ds).filter(msg => msg.type === 'message').map(msg => msg.turnId);
}
function rechecks(ds: DaemonSession): string[] {
  return inputs(ds).filter(turnId => turnId.startsWith('bmx-silent-recheck:'));
}
function receipts(): string[] {
  const text = tr('worker.silent_turn_receipt', undefined, localeForBot(APP));
  return sessionReplyMock.mock.calls.filter(call => call[1] === text).map(call => String(call[4]));
}

let shapes = 0;
describe('silentTurnRecheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mkdirSync(mocks.dataDir, { recursive: true });
    mocks.sessions.clear();
    activeSessions.clear();
    forks.length = 0;
    personal.config = undefined;
    sessionReplyMock.mockResolvedValue('om_receipt');
    mocks.getChatMode.mockResolvedValue('group');
    mocks.forkWorker.mockImplementation((ds: any, _input: unknown, turn: any) => {
      const worker = new EventEmitter() as any;
      Object.assign(worker, {
        killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(), pid: 4242,
        stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      ds.worker = worker;
      forks.push({ ds, turnId: turn?.turnId });
      return true;
    });
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER, OTHER],
      disableStreamingCard: true, defaultWorkingDir: '/tmp', silentTurnRecheck: true, replyDelivery: 'send',
    });
    bot.resolvedAllowedUsers = [OWNER, OTHER];
    bot.botOpenId = BOT_OPEN_ID;
  });

  it('真人 @ 的一轮静默收尾：再问一次，说清是谁发来的，第一次不发「无需回复」回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_ask', 'bot');
    await terminal(ds, 'om_ask');

    expect(rechecks(ds)).toEqual([recheckId('om_ask')]);
    const message = sent(ds).find(msg => msg.turnId === recheckId('om_ask'));
    expect(message.content).toContain('小明');
    expect(message.content).toContain('om_ask');
    expect(message.content).toContain('botmux send --response-kind final --mention-back');
    expect(message.content).toContain('BOTMUX_NOTHING_TO_SEND');
    expect(ds.session.turnReplyContexts?.[recheckId('om_ask')]?.target)
      .toEqual(ds.session.turnReplyContexts?.['om_ask']?.target);
    expect(receipts()).toEqual([]);
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('第二次仍判不用回：不再问，照现状发一条回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_twice', 'bot');
    await terminal(ds, 'om_twice');
    await terminal(ds, recheckId('om_twice'));

    expect(rechecks(ds)).toEqual([recheckId('om_twice')]);
    expect(receipts()).toEqual([recheckId('om_twice')]);
    expect(ds.silentIdleTurnId).toBe(recheckId('om_twice'));
  });

  it('第二次回了：不发「无需回复」回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_answered_later', 'bot');
    await terminal(ds, 'om_answered_later');
    ds.turnTerminalCarriers = new Map([[recheckId('om_answered_later'), { messageId: 'om_answer', kind: 'non_patchable', responseKind: 'final' }]]);
    await terminal(ds, recheckId('om_answered_later'));

    expect(receipts()).toEqual([]);
  });

  it('同一条终态重复到达，只补一次，也不冒出回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_replay', 'bot');
    await Promise.all([terminal(ds, 'om_replay'), terminal(ds, 'om_replay')]);
    await terminal(ds, 'om_replay');

    expect(rechecks(ds)).toHaveLength(1);
    expect(receipts()).toEqual([]);
    expect(ds.silentIdleTurnId).toBeUndefined();
  });

  it('daemon 重启后原消息重投：补过的不再补，未决原轮也不提前发回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_restart', 'bot');
    // 重启只留下存盘的回复上下文；上一个进程已经补过这一条，但终态未知。
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      [recheckId('om_restart')]: ds.session.turnReplyContexts!['om_restart']!,
    };
    await terminal(ds, 'om_restart');

    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual([]);
  });

  it('只 @ 了它、没带别的字，也算直接发给它', async () => {
    const ds = await openTopic();
    const data = event('om_bare', 'bot');
    data.message.content = JSON.stringify({ text: '@_user_1' });
    await handleThreadReply(data, ctx('om_bare', { senderOpenId: OWNER }));
    await terminal(ds, 'om_bare');
    expect(rechecks(ds)).toEqual([recheckId('om_bare')]);
  });

  it('私聊里不用 @ 也算直接发给它', async () => {
    getBot(APP).config.regularGroupMentionMode = 'never';
    const ds = await openTopic({ chatType: 'p2p' });
    await say(ds, 'om_dm', 'none', { chatType: 'p2p' });
    await terminal(ds, 'om_dm');
    expect(rechecks(ds)).toEqual([recheckId('om_dm')]);
  });

  it.each(['p2p', 'group'] as const)('整个聊天共用一个会话（%s）：补问的答复挂在被问的那条下面，不挂到第一条', async chatType => {
    getBot(APP).config.regularGroupReplyMode = 'chat';
    const ds = await openChat(chatType);
    const id = `om_second_${chatType}`;
    await handleThreadReply(topLevel(id, chatType === 'p2p' ? 'none' : 'bot', chatType), chatCtx(id, chatType));
    await terminal(ds, id);

    expect(rechecks(ds)).toEqual([recheckId(id)]);
    expect(ds.scope).toBe('chat');
    expect(ds.session.replyTargets![recheckId(id)]!.rootMessageId).toBeUndefined();
    expect(ds.session.currentReplyTarget).toBeUndefined();
    const { requesterOpenId, quoteTargetId, target } = ds.session.turnReplyContexts![id]!;
    expect(ds.session.turnReplyContexts![recheckId(id)]).toMatchObject({ requesterOpenId, quoteTargetId, target });
    expect(quoteTargetId).toBe(id);
  });

  it.each([
    ['别人在这个话题里没 @', 'none', OTHER],
    ['开话题的人没 @，同一话题里可能有几个机器人都收到了', 'none', OWNER],
    ['@ 的是别人', 'other', OWNER],
  ] as const)('不补：%s', async (_name, mention, sender) => {
    getBot(APP).config.regularGroupMentionMode = 'topic';
    const ds = await openTopic();
    const id = `om_overheard_${shapes++}`;
    await say(ds, id, mention, { sender });
    await terminal(ds, id);
    expect(rechecks(ds)).toEqual([]);
  });

  it('不补：群监听收到的消息', async () => {
    const bot = getBot(APP);
    bot.config.messageListeners = { [CHAT]: { enabled: true, prompt: '只有报警才处理', replyPolicy: { mode: 'chat' } } } as any;
    const ds = await openChat('group');
    const data = topLevel('om_listened', 'none', 'group');
    const messageListener = evaluateMessageListener({
      bot, chatId: CHAT, message: data.message, senderOpenId: OWNER, senderTypeRaw: 'user', explicitlyMentionedThisBot: false,
    });
    expect(messageListener).toBeTruthy();
    await handleThreadReply(data, chatCtx('om_listened', 'group', { messageListener }));
    expect(inputs(ds)).toContain('om_listened');
    await terminal(ds, 'om_listened');
    expect(rechecks(ds)).toEqual([]);
  });

  // 同事私聊主人默认走访客审批，不进普通会话；机器人的访客权限单独设过，或对方是外部人，才会走到这里。
  it.each<[string, boolean]>([
    ['同事，机器人的访客权限设成只读', false],
    ['外部人，消息由插件转来', true],
  ])('不补：别人私聊的是主人，机器人只是替他代答（%s）', async (_name, external) => {
    const bot = getBot(APP);
    bot.config.replyDelivery = 'transcript';
    if (!external) bot.config.guestToolPolicy = 'readonly';
    personal.config = {
      enabled: true, targetBotAppId: APP, targets: [{ openId: OWNER, name: '主人' }], chatScope: 'all',
      enableDm: true, triggerPrefixes: ['ask'], transport: 'platform',
      ...(external ? { allowExternal: true, inboundTransport: 'plugin' } : {}),
    };
    const DM = 'oc_owner_and_peer';
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP, resolveMode: () => resolveEffectiveSubstituteMode(APP), ownsSession: () => false,
      handleNewTopic, handleThreadReply,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined },
    });
    await deliver({
      eventId: 'e_peer', providerMessageId: 'om_peer', openMessageId: 'om_peer', chatId: DM, providerChatId: DM, openChatId: DM,
      chatType: 'p2p', chatMode: 'direct', isExternal: external, sender: { openId: OTHER, senderType: 'user', isSelf: false },
      p2pPeer: { chatId: DM, peerOpenId: OTHER, isOwnerSelfChat: false, isExternal: external },
      mentions: [], text: 'ask 在吗', hasAttachments: false, createdAtMs: Date.now(),
    }, { self: { openId: OWNER }, ...(external ? { pluginId: 'im-bridge' } : { nativeP2p: true }) });
    const ds = readyFork();
    const id = forks[0]!.turnId!;
    expect(ds.directlyAddressedTurns?.has(id)).toBe(true);
    await terminal(ds, id);
    expect(rechecks(ds)).toEqual([]);
  });

  it('bots.json 里只认明确的 true，/botconfig 也能改', () => {
    const parsed = (value: unknown) => parseBotConfigsFromText(JSON.stringify([
      { larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', silentTurnRecheck: value },
    ]))[0]!.silentTurnRecheck;
    expect([parsed(true), parsed(false), parsed('true'), parsed(undefined)]).toEqual([true, undefined, undefined, undefined]);
    expect(findConfigField('silentTurnRecheck')).toMatchObject({ kind: 'boolean', effect: 'immediate' });
  });

  it('不补：开关没开', async () => {
    delete getBot(APP).config.silentTurnRecheck;
    const ds = await openTopic();
    await say(ds, 'om_off', 'bot');
    await terminal(ds, 'om_off');
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual(['om_off']);
  });

  it('不补：发起人是机器人，或不知道是谁', async () => {
    const ds = await openTopic();
    for (const [turnId, requesterIsBot] of [['om_from_bot', true], ['om_unknown', undefined]] as const) {
      await say(ds, turnId, 'bot');
      ds.session.turnReplyContexts![turnId]!.requesterIsBot = requesterIsBot;
      await terminal(ds, turnId);
    }
    expect(rechecks(ds)).toEqual([]);
  });

  it('不补：没有「直接发给它」记录的轮次（定时、触发器、HTTP、透传命令都不登记）', async () => {
    const ds = await openTopic();
    await say(ds, 'om_unrecorded', 'bot');
    ds.directlyAddressedTurns!.delete('om_unrecorded');
    await terminal(ds, 'om_unrecorded');
    expect(rechecks(ds)).toEqual([]);
  });

  it.each([
    ['正文为空、不是主动判静默', { outputDisposition: 'empty_answer' }],
    ['没有静默哨兵', { outputDisposition: undefined }],
    ['被叫停', { status: 'cancelled' }],
    ['失败', { status: 'failed', errorCode: 'cli_exit' }],
    ['后台任务还在跑', { backgroundTasks: { count: 1 } }],
    ['并进了别的轮次', { absorbedIntoTurnId: 'om_host', absorbedCoverage: 'host_execution' }],
  ])('不补：%s', async (_name, extra) => {
    const ds = await openTopic();
    const id = `om_shape_${shapes++}`;
    await say(ds, id, 'bot');
    ds.session.ordinaryTurnRecovery = undefined; // 不让失败恢复先接手，只看这一轮怎么收的尾
    await terminal(ds, id, extra);
    expect(rechecks(ds)).toEqual([]);
  });

  it.each(['final', 'progress'] as const)('不补：这一轮已经用 botmux send 发过（%s）', async responseKind => {
    const ds = await openTopic();
    const id = `om_sent_${responseKind}`;
    await say(ds, id, 'bot');
    ds.turnTerminalCarriers = new Map([[id, { messageId: 'om_answer', kind: 'non_patchable', responseKind }]]);
    await terminal(ds, id);
    expect(rechecks(ds)).toEqual([]);
  });

  it.each<[string, (ds: DaemonSession, turnId: string) => unknown]>([
    ['发送账本里已有这一轮的正式答复', (ds, turnId) => new TurnSendLedger(mocks.dataDir)
      .execute({ larkAppId: APP, sessionId: ds.session.sessionId, turnId }, 'final', 'body', async () => 'om_answer')],
    ['必须回答的轮次，漏答另有警告', (ds, turnId) => {
      ds.initConfig = { finalOutputHandoff: { version: 2, token: 'trial', frozenImOnly: true } } as DaemonSession['initConfig'];
      ds.worker!.removeAllListeners('message');
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      outputDeliveryJournal(mocks.dataDir, APP).rememberSink(ds.session.sessionId, turnId,
        { kind: 'im', context: { target: { mode: 'thread', rootMessageId: ROOT } }, chatId: CHAT, chatType: 'group', answerRequired: true });
    }],
    ['不对外显示任何东西的会话', ds => { ds.session.messageListenerRun = { replyMode: 'none' } as any; }],
    ['已经由只读续跑接手', () => { vi.mocked(readonlyTaskContinuationHandlesTerminal).mockReturnValue(true); }],
  ])('不补：%s', async (_name, arrange) => {
    const ds = await openTopic();
    const id = `om_settled_${shapes++}`;
    await say(ds, id, 'bot');
    await arrange(ds, id);
    await terminal(ds, id);
    vi.mocked(readonlyTaskContinuationHandlesTerminal).mockReturnValue(false);
    expect(rechecks(ds)).toEqual([]);
  });

  it('不补：已经有新消息排着', async () => {
    const ds = await openTopic();
    await say(ds, 'om_first', 'bot');
    await say(ds, 'om_second', 'bot');
    await terminal(ds, 'om_first');
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual(['om_first']);
  });

  it('准备补的空当来了新消息：让新消息走，旧轮照现状发回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_race', 'bot');
    const prepare = vi.fn(async () => { ds.lastCliInputTurnId = 'om_newer'; });
    initWorkerPool({
      sessionReply: sessionReplyMock, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1,
      closeSession: vi.fn(), prepareRawInputTurn: prepare,
      onTurnTerminal: () => { ds.activeInteractiveTurn = undefined; },
    } as any);
    setActiveSessionsRegistry(activeSessions);
    await terminal(ds, 'om_race');
    expect(prepare).toHaveBeenCalled();
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual(['om_race']);
  });

  it('不补：用户点过停止，哪怕 CLI 仍按正常结束上报', async () => {
    const ds = await openTopic();
    await say(ds, 'om_stopped', 'bot');
    sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any);
    await terminal(ds, 'om_stopped');
    expect(rechecks(ds)).toEqual([]);
  });

  it.each<[string, (ds: DaemonSession, turnId: string) => unknown]>([
    ['Codex App', (ds, replyTurnId) => {
      ds.codexAppInterruptTarget = { generation: 1, turnEpoch: 1, replyTurnId } as any;
      return interruptCodexAppTurn(ds);
    }],
    ['Remote Runner', ds => stopActiveWorkerTurn(ds, 2_000)],
  ])('不补：%s 的停止走自己的路，也算叫停', async (_name, stop) => {
    const ds = await openTopic();
    const id = `om_stop_path_${shapes++}`;
    await say(ds, id, 'bot');
    void stop(ds, id);
    await terminal(ds, id);
    expect(rechecks(ds)).toEqual([]);
  });

  it('准备补的空当用户点了停止：不补', async () => {
    const ds = await openTopic();
    await say(ds, 'om_stop_gap', 'bot');
    initWorkerPool({
      sessionReply: sessionReplyMock, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1,
      closeSession: vi.fn(),
      prepareRawInputTurn: async () => { sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any); },
      onTurnTerminal: () => { ds.activeInteractiveTurn = undefined; },
    } as any);
    setActiveSessionsRegistry(activeSessions);
    await terminal(ds, 'om_stop_gap');
    expect(rechecks(ds)).toEqual([]);
  });

  it.each<[string, (ds: DaemonSession, turnId: string) => void]>([
    ['在等外部授权', (ds, turnId) => { ds.authorizationWaitTurns = new Set([turnId]); }],
    ['跨群转来的消息', (ds, turnId) => { ds.session.turnReplyContexts![turnId]!.crossChatOrigin = { chatId: 'oc_origin' } as any; }],
    ['接管来的会话', ds => { ds.adoptedFrom = {} as any; }],
    ['会议接收会话', ds => { ds.session.vcMeetingReceiver = {} as any; }],
    ['工作流节点', ds => { ds.session.workflowNode = {} as any; }],
    ['按人分道的会话', ds => { ds.session.principalLane = {} as any; }],
    ['共用目录排队的会话', ds => { ds.session.xpiSharedCwdAdmissionGroupId = 'group'; }],
  ])('不补：%s', async (_name, arrange) => {
    const ds = await openTopic();
    const id = `om_guard_${shapes++}`;
    await say(ds, id, 'bot');
    arrange(ds, id);
    expect(recheckSilentTurn(ds, id)).toBeUndefined();
  });

  it('有状态卡时：补上了，卡上的「AI 判断无需回复」等补的那一轮再写，也不另发回执', async () => {
    delete getBot(APP).config.disableStreamingCard;
    const ds = await openTopic();
    await say(ds, 'om_card', 'bot');
    await vi.waitFor(() => expect(ds.streamCardId).toBeTruthy());
    await terminal(ds, 'om_card');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(rechecks(ds)).toEqual([recheckId('om_card')]);
    expect(ds.silentIdleTurnId).toBeUndefined();
    await terminal(ds, recheckId('om_card'));
    await vi.waitFor(() => expect(ds.silentIdleTurnId).toBe(recheckId('om_card')));
    expect(receipts()).toEqual([]);
  });

  it('补的那一轮排着时登记的 @ 不会让它再补一次', async () => {
    const ds = await openTopic();
    await say(ds, 'om_chain', 'bot');
    await terminal(ds, 'om_chain');
    recordTurnExplicitMention(ds, recheckId('om_chain'), true);
    await terminal(ds, recheckId('om_chain'));
    expect(rechecks(ds)).toEqual([recheckId('om_chain')]);
  });

  it('自动转发最终回复的机器人：提示里让它直接写在最终回复里', async () => {
    getBot(APP).config.replyDelivery = 'transcript';
    const ds = await openTopic();
    await say(ds, 'om_transcript', 'bot');
    await terminal(ds, 'om_transcript');
    const message = sent(ds).find(msg => msg.turnId === recheckId('om_transcript'));
    expect(message?.content).toContain('最终回复');
    expect(message?.content).not.toContain('botmux send');
  });

  it('原轮 final 仍在投递时先等它落定，不再补问', async () => {
    const ds = await openTopic();
    await say(ds, 'om_final_in_flight', 'bot');
    const provider = deferred();
    sessionReplyMock.mockImplementationOnce(async () => {
      await provider.promise;
      return 'om_original_answer';
    });
    const worker = ds.worker as unknown as EventEmitter;
    const finalDelivery = Promise.all(worker.listeners('message').map(listener => listener.call(worker, {
      type: 'final_output', sessionId: ds.session.sessionId, turnId: 'om_final_in_flight',
      content: 'original answer', lastUuid: 'uuid-original-answer',
    })));
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalled());
    const handling = terminal(ds, 'om_final_in_flight');
    await new Promise(resolve => setTimeout(resolve, 30));
    provider.resolve();
    await Promise.all([handling, finalDelivery]);
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual([]);
  });

  it('原轮 final 投递结果未知时不再补问', async () => {
    const ds = await openTopic();
    await say(ds, 'om_unknown_final', 'bot');
    const key = { larkAppId: APP, sessionId: ds.session.sessionId, turnId: 'om_unknown_final', dispatchAttempt: 2 };
    await expect(new TurnSendLedger(mocks.dataDir).execute(key, 'final', 'possibly delivered', async () => {
      throw new Error('provider response lost');
    }, { fenced: true })).rejects.toThrow('provider response lost');
    expect(new TurnSendLedger(mocks.dataDir).read(key)?.publication).toBeDefined();
    await terminal(ds, 'om_unknown_final', { dispatchAttempt: 2 });
    expect(rechecks(ds)).toEqual([]);
  });

  it('durable activation tail 已有新消息时不补问', async () => {
    const ds = await openTopic();
    await say(ds, 'om_before_tail', 'bot');
    expect(admitQueuedActivationTail(ds, {
      userPrompt: 'newer human input', turnId: 'om_newer_tail', cliInput: { content: 'newer human input' },
    })).toBeDefined();
    await terminal(ds, 'om_before_tail');
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_newer_tail']);
  });

  it('慢身份准备期间真实 /stop 先完成准入并取消待提交补问', async () => {
    getBot(APP).config.regularGroupMentionMode = 'never';
    const ds = await openTopic();
    await say(ds, 'om_stop_during_prepare', 'bot');
    const held = deferred();
    const prepare = installPrepare(ds, () => held.promise);
    const original = terminal(ds, 'om_stop_during_prepare');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    const data = event('om_stop_real_admission', 'none');
    data.message.content = JSON.stringify({ text: '/stop' });
    let stopped = false;
    const stopping = handleThreadReply(data, ctx('om_stop_real_admission', { senderOpenId: OWNER }))
      .then(() => { stopped = true; });
    try {
      await vi.waitFor(() => expect(stopped).toBe(true));
    } finally {
      held.resolve();
      await Promise.all([original, stopping]);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rechecks(ds)).toEqual([]);
    expect(ds.session.turnReplyContexts?.[recheckId('om_stop_during_prepare')]).toBeUndefined();
  });

  it('慢身份准备期间真人新消息先完成准入并取代待提交补问', async () => {
    getBot(APP).config.regularGroupMentionMode = 'never';
    const ds = await openTopic();
    await say(ds, 'om_newer_during_prepare', 'bot');
    const held = deferred();
    const prepare = installPrepare(ds, () => held.promise);
    const original = terminal(ds, 'om_newer_during_prepare');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    const newer = say(ds, 'om_real_newer_waiting', 'none');
    try {
      await vi.waitFor(() => expect(inputs(ds)).toContain('om_real_newer_waiting'));
    } finally {
      held.resolve();
      await Promise.all([original, newer]);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rechecks(ds)).toEqual([]);
    expect(ds.session.turnReplyContexts?.[recheckId('om_newer_during_prepare')]).toBeUndefined();
  });

  it('提交前关闭 silentTurnRecheck 取消待提交补问并回滚上下文', async () => {
    const ds = await openTopic();
    await say(ds, 'om_off_during_prepare', 'bot');
    const held = deferred();
    const prepare = installPrepare(ds, () => held.promise);
    const original = terminal(ds, 'om_off_during_prepare');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    delete getBot(APP).config.silentTurnRecheck;
    held.resolve();
    await original;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rechecks(ds)).toEqual([]);
    expect(ds.session.turnReplyContexts?.[recheckId('om_off_during_prepare')]).toBeUndefined();
  });

  describe('给补的那一轮准备的身份', () => {
    const refused = { ok: false, reason: 'not_authorized', error: 'credential_not_found', authorizeUrl: 'https://platform.example.test/credentials' };
    const outage = { ok: false, reason: 'unavailable', error: 'timeout' };
    const grantFor = (unionId: string) => ({ ok: true, value: {
      tool: 'lark-cli', unionId, expiresAt: Date.now() + 3_600_000,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: `token-of-${unionId}` },
    } });

    /** 真的写身份文件，只有平台的授权结果是假的；补的那一轮的结果到 settle 才回来。 */
    async function slowRecheckIdentity() {
      getBot(APP).config.triggerUserAuth = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }) as any;
      const answer = deferred();
      let result: unknown;
      const requested = vi.fn();
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm' }),
        resolveUnionId: async (_app: string, openId: string) => openId === OWNER ? 'on_owner' : 'on_other',
        requestGrant: async (req: any) => {
          if (!String(req.turnId).startsWith('bmx-silent-recheck:')) return grantFor(req.unionId);
          requested();
          await answer.promise;
          return result;
        },
      } as any);
      const publish = vi.fn(publishTurnCliIdentity);
      const refresh = loadDaemonFunction<(ds: DaemonSession, turnId: string) => Promise<void>>('refreshTurnCliIdentity', {
        pickTurnReplyTarget, config: liveConfig, getBot, localeForBot,
        identityPublicationConflicted: () => false, dispatchUserForTurn: async () => undefined,
        isPersonActorTurnId, isRunAsTurnId, isUnattendedIdentityTurnId, allowsPersonalIdentityForTurn,
        identityModelForPublication: () => 'single', publishTurnCliIdentity: publish,
        noteSessionPrincipal, sessionPrincipalOpenId, clearRestoredLapses: () => {}, unattendedTask: () => ({ taskId: 'x' }),
      });
      const ds = await openTopic();
      const id = `om_identity_${shapes++}`;
      await say(ds, id, 'bot');
      installPrepare(ds, turnId => refresh(ds, turnId));
      const original = terminal(ds, id);
      await vi.waitFor(() => expect(requested).toHaveBeenCalled());
      const path = sessionIdentityPath(liveConfig.session.dataDir, ds.session.sessionId, 'lark-cli');
      return {
        ds, id, refresh,
        /** 写完以后续期、重试还会再问这一句。 */
        stillValid: () => publish.mock.calls.map(([args]) => args).find(args => args.turnId === recheckId(id))!.validateBeforeWrite!(),
        file: () => existsSync(path) ? readFileSync(path, 'utf8') : '',
        settle: async (value: unknown) => {
          result = value;
          answer.resolve();
          await original;
          await new Promise(resolve => setTimeout(resolve, 50));
        },
      };
    }
    afterEach(() => { __setPlatformCredentialDepsForTest(null); });

    it.each<[string, string, () => unknown]>([
      ['拿到授权', OTHER, () => grantFor('on_owner')],
      ['没授权', OTHER, () => refused],
      ['平台超时', OTHER, () => outage],
      ['平台超时，新消息还是同一个人发的', OWNER, () => outage],
    ])('新消息已经写好自己的，迟到的补问才%s：新消息的原样留着', async (_name, sender, late) => {
      const { ds, id, file, settle } = await slowRecheckIdentity();
      await say(ds, `${id}_new`, 'bot', { sender });
      const written = file();
      expect(written).toContain(`${id}_new`);
      await settle(late());
      expect(file()).toBe(written);
      expect(rechecks(ds)).toEqual([]);
    });

    it('别的轮次写好了自己的、还没交给 CLI：迟到的补问也不写', async () => {
      const { ds, id, refresh, file, settle } = await slowRecheckIdentity();
      ds.session.replyTargets = { ...ds.session.replyTargets, [`${id}_new`]: {
        senderOpenId: OTHER, participants: [{ openId: OTHER, isBot: false }], updatedAt: new Date().toISOString(),
      } };
      const principal = () => sessionPrincipalOpenId(ds.session, APP, ds.chatId, ds.chatType);
      await refresh(ds, `${id}_new`);
      const [written, person] = [file(), principal()];
      expect(written).toContain(`${id}_new`);
      await settle(grantFor('on_owner'));
      expect(file()).toBe(written);
      expect(principal()).toBe(person); // 会话记住的「现在是谁」也不动
      expect(rechecks(ds)).toEqual([]);
    });

    it.each<[string, boolean, (ds: DaemonSession) => unknown]>([
      ['没人打断：写', true, () => {}],
      ['用户点了停止：不写', false, ds => sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any)],
      ['会话换了工作进程：不写', false, ds => {
        ds.worker = Object.assign(new EventEmitter(), { killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(), pid: 4343 }) as any;
      }],
    ])('%s', async (_name, writes, meanwhile) => {
      const { ds, id, file, stillValid, settle } = await slowRecheckIdentity();
      meanwhile(ds);
      await settle(grantFor('on_owner'));
      expect(rechecks(ds)).toEqual(writes ? [recheckId(id)] : []);
      expect(file().includes(recheckId(id))).toBe(writes);
      // 补上以后再来新消息，这一轮自己的身份照样有效；没补成的一直作废。
      ds.lastCliInputTurnId = 'om_later';
      expect(stillValid()).toBe(writes);
    });

    it('作废过一次就一直作废：开关关了又开，也不会没有身份就补上去', async () => {
      const { ds, file, settle } = await slowRecheckIdentity();
      const before = file();
      delete getBot(APP).config.silentTurnRecheck;
      expect(ds.silentRecheck!.abandoned()).toBe(true);
      getBot(APP).config.silentTurnRecheck = true;
      await settle(grantFor('on_owner'));
      expect(rechecks(ds)).toEqual([]);
      expect(file()).toBe(before);
    });

    it('定时任务准备自己的身份时，还没提交的补问让路', async () => {
      const { ds, settle } = await slowRecheckIdentity();
      const scheduled = loadDaemonFunction<(ds: DaemonSession, turnId: string) => Promise<void>>('prepareScheduledTurnCliIdentity', {
        identityPublicationConflicted: () => false, parseScheduledTurnId: () => 'task', scheduleAuthorityStore: undefined,
        prepareDelegatedScheduledTurnIdentity: async () => true, noteSessionPrincipal: () => {},
      });
      await scheduled(ds, 'schedule:task');
      await settle(grantFor('on_owner'));
      expect(rechecks(ds)).toEqual([]);
    });

    it.each<[string, (ds: DaemonSession) => void]>([
      ['会话关闭', ds => { ds.session.status = 'closed'; }],
      ['不再拥有 active session', ds => {
        for (const [key, value] of activeSessions) if (value === ds) activeSessions.delete(key);
      }],
    ])('生命周期失效后，迟到的补问身份也不能写入：%s', async (_name, invalidate) => {
      const { ds, id, file, settle } = await slowRecheckIdentity();
      invalidate(ds);
      await settle(grantFor('on_owner'));
      expect(rechecks(ds)).toEqual([]);
      expect(file()).not.toContain(recheckId(id));
    });
  });

  it('准备超时恢复原轮回执、清理上下文且不遗留互斥锁', async () => {
    const ds = await openTopic();
    await say(ds, 'om_prepare_forever', 'bot');
    const prepare = installPrepare(ds, () => new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const original = terminal(ds, 'om_prepare_forever');
      await vi.advanceTimersByTimeAsync(1);
      expect(prepare).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await original;
      expect(receipts()).toEqual(['om_prepare_forever']);
      expect(ds.session.turnReplyContexts?.[recheckId('om_prepare_forever')]).toBeUndefined();
      await withBotTurnAdmission(APP, async () => {});
      expect(rechecks(ds)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('补问已答复后重放原终态，不再发原轮无需回复回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_restart_answered', 'bot');
    const continuation = recheckId('om_restart_answered');
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      [continuation]: ds.session.turnReplyContexts!['om_restart_answered']!,
    };
    await new TurnSendLedger(mocks.dataDir).execute({
      larkAppId: APP, sessionId: ds.session.sessionId, turnId: continuation,
    }, 'final', 'answer from recheck', async () => 'om_recheck_answer', {
      marker: { content: 'answer from recheck', responseKind: 'final', targetChatId: CHAT, targetRootMessageId: ROOT },
    });
    ds.currentTurnId = continuation;
    ds.lastCliInputTurnId = continuation;
    await terminal(ds, 'om_restart_answered');
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual([]);
  });

  it('原轮回执写入前补问 final 才落定，也不发无需回复', async () => {
    const ds = await openTopic();
    await say(ds, 'om_recheck_lands_before_write', 'bot');
    const continuation = recheckId('om_recheck_lands_before_write');
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      [continuation]: ds.session.turnReplyContexts!['om_recheck_lands_before_write']!,
    };
    ds.currentTurnId = continuation;
    ds.lastCliInputTurnId = continuation;
    ds.session.silentRecheckTurns = {
      [continuation]: { sourceTurnId: 'om_recheck_lands_before_write', state: 'failed', at: Date.now() },
    };
    const provider = deferred();
    let writes = 0;
    sessionReplyMock.mockImplementationOnce(async (...args: any[]) => {
      await provider.promise;
      await args[5]?.beforeWrite?.();
      writes++;
      return 'om_unexpected_receipt';
    });
    await terminal(ds, 'om_recheck_lands_before_write');
    await vi.waitFor(() => expect(sessionReplyMock).toHaveBeenCalled());
    await new TurnSendLedger(mocks.dataDir).execute({
      larkAppId: APP, sessionId: ds.session.sessionId, turnId: continuation,
    }, 'final', 'late recheck answer', async () => 'om_late_recheck_answer', {
      marker: { content: 'late recheck answer', responseKind: 'final', targetChatId: CHAT, targetRootMessageId: ROOT },
    });
    provider.resolve();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(writes).toBe(0);
    expect(rechecks(ds)).toEqual([]);
  });

  it('补问 IPC 接受结果未知时保留回复路由和活动状态，不发原轮无需回复', async () => {
    const ds = await openTopic();
    await say(ds, 'om_ipc_unknown', 'bot');
    const continuation = recheckId('om_ipc_unknown');
    let touchedTransport = false;
    vi.mocked((ds.worker as any).send).mockImplementation((msg: any) => {
      if (msg.turnId === continuation) {
        touchedTransport = true;
        throw new Error('IPC acceptance unknown');
      }
      return true;
    });
    await terminal(ds, 'om_ipc_unknown');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(touchedTransport).toBe(true);
    expect(ds.authorizationContinuation?.turnId).toBe(continuation);
    expect(ds.activeInteractiveTurn?.turnId).toBe(continuation);
    expect(ds.session.turnReplyContexts?.[continuation]).toBeDefined();
    expect(ds.session.replyTargets?.[continuation]).toBeDefined();
    expect(ds.currentTurnId).toBe(continuation);
    expect(receipts()).toEqual([]);
  });

  it('补问已提交但未终态时重启，原轮重放继续等待而不是发无需回复', async () => {
    const ds = await openTopic();
    await say(ds, 'om_restart_pending', 'bot');
    await terminal(ds, 'om_restart_pending');
    const continuation = recheckId('om_restart_pending');
    expect(ds.session.silentRecheckTurns?.[continuation]).toMatchObject({ state: 'pending' });
    ds.activeInteractiveTurn = { turnId: continuation, caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' }, userPrompt: 'recheck' };
    ds.currentTurnId = continuation;
    ds.lastCliInputTurnId = continuation;
    await terminal(ds, 'om_restart_pending');
    expect(receipts()).toEqual([]);
  });

  it('补问已静默终态后重放原轮，不重复发原轮回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_restart_silent', 'bot');
    await terminal(ds, 'om_restart_silent');
    const continuation = recheckId('om_restart_silent');
    await terminal(ds, continuation);
    expect(receipts()).toEqual([continuation]);
    expect(ds.session.silentRecheckTurns?.[continuation]).toMatchObject({ state: 'silent' });
    await terminal(ds, 'om_restart_silent');
    expect(receipts()).toEqual([continuation]);
  });

  it('补问失败终态后重放原轮，恢复原轮静默回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_restart_failed', 'bot');
    await terminal(ds, 'om_restart_failed');
    const continuation = recheckId('om_restart_failed');
    ds.session.ordinaryTurnRecovery = undefined;
    await terminal(ds, continuation, { status: 'failed', errorCode: 'cli_exit', outputDisposition: undefined });
    expect(ds.session.silentRecheckTurns?.[continuation]).toMatchObject({ state: 'failed' });
    await terminal(ds, 'om_restart_failed');
    expect(receipts()).toEqual(['om_restart_failed']);
  });

  it('prepare 中更换 worker，原轮仍按原样完成静默结算', async () => {
    const ds = await openTopic();
    await say(ds, 'om_worker_replaced', 'bot');
    const held = deferred();
    const prepare = installPrepare(ds, () => held.promise);
    const original = terminal(ds, 'om_worker_replaced');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    ds.worker = Object.assign(new EventEmitter(), {
      killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(), pid: 4343,
    }) as any;
    held.resolve();
    await original;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rechecks(ds)).toEqual([]);
    expect(receipts()).toEqual(['om_worker_replaced']);
  });

  it('补问 final commit-unknown 后重放原终态，不能发无需回复', async () => {
    const ds = await openTopic();
    await say(ds, 'om_recheck_unknown_replay', 'bot');
    const continuation = recheckId('om_recheck_unknown_replay');
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      [continuation]: ds.session.turnReplyContexts!['om_recheck_unknown_replay']!,
    };
    await expect(new TurnSendLedger(mocks.dataDir).execute({
      larkAppId: APP, sessionId: ds.session.sessionId, turnId: continuation,
    }, 'final', 'possibly delivered recheck answer', async () => {
      throw new Error('recheck provider response lost');
    }, { fenced: true })).rejects.toThrow('recheck provider response lost');
    ds.currentTurnId = continuation;
    ds.lastCliInputTurnId = continuation;
    ds.session.silentRecheckTurns = {
      [continuation]: { sourceTurnId: 'om_recheck_unknown_replay', state: 'failed', at: Date.now() },
    };
    await terminal(ds, 'om_recheck_unknown_replay');
    expect(receipts()).toEqual([]);
  });

  it('补问自身 final commit-unknown，不能发补问自己的无需回复回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_own_unknown', 'bot');
    await terminal(ds, 'om_own_unknown');
    const continuation = recheckId('om_own_unknown');
    await expect(new TurnSendLedger(mocks.dataDir).execute({
      larkAppId: APP, sessionId: ds.session.sessionId, turnId: continuation,
    }, 'final', 'possibly delivered recheck answer', async () => {
      throw new Error('recheck provider response lost');
    }, { fenced: true })).rejects.toThrow('recheck provider response lost');
    await terminal(ds, continuation);
    expect(receipts()).toEqual([]);
  });

  it.each<[string, (ds: DaemonSession) => void]>([
    ['会话关闭', ds => { ds.session.status = 'closed'; }],
    ['不再拥有 active session', ds => {
      for (const [key, value] of activeSessions) if (value === ds) activeSessions.delete(key);
    }],
  ])('补问取消后，%s 不能迟到发送原轮回执', async (_name, invalidate) => {
    const ds = await openTopic();
    await say(ds, 'om_lifecycle_receipt', 'bot');
    const held = deferred();
    const prepare = installPrepare(ds, () => held.promise);
    const original = terminal(ds, 'om_lifecycle_receipt');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    invalidate(ds);
    held.resolve();
    await original;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(receipts()).toEqual([]);
  });

  it('Stop 取消补问后重放原轮，不复活原轮 mention 或无需回复回执', async () => {
    const ds = await openTopic();
    await say(ds, 'om_stop_recheck', 'bot');
    await terminal(ds, 'om_stop_recheck');
    const continuation = recheckId('om_stop_recheck');
    sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any);
    await terminal(ds, continuation, { status: 'cancelled', outputDisposition: undefined });
    expect(ds.session.silentRecheckTurns?.[continuation]).toMatchObject({ state: 'cancelled' });
    await terminal(ds, 'om_stop_recheck');
    expect(receipts()).toEqual([]);
    expect(ds.directlyAddressedTurns?.has('om_stop_recheck')).not.toBe(true);
  });

  it('补问失败即按来源轮补偿一次，后续重放不重复发送', async () => {
    const ds = await openTopic();
    await say(ds, 'om_failed_no_replay', 'bot');
    await terminal(ds, 'om_failed_no_replay');
    const continuation = recheckId('om_failed_no_replay');
    ds.session.ordinaryTurnRecovery = undefined;
    await terminal(ds, continuation, { status: 'failed', errorCode: 'cli_exit', outputDisposition: undefined });
    expect(receipts()).toEqual(['om_failed_no_replay']);
    await terminal(ds, 'om_failed_no_replay');
    expect(receipts()).toEqual(['om_failed_no_replay']);
  });
});
