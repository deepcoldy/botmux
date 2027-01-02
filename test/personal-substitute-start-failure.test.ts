/**
 * AI 分身收下了提问，CLI 却起不来：提问要么随后得到处理，要么让机主知道，不能两头都没有。
 *
 * 驱动真实的分身投递、handleNewTopic / handleThreadReply 和会话存储；只替换飞书客户端
 * 与 worker 进程。目录不存在时走真实的 forkWorker（它会拒绝启动），其余情况用假 worker。
 *
 * Run: bun x vitest run --project unit test/personal-substitute-start-failure.test.ts
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-substitute-start-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    dataDir,
    personal: {} as Record<string, unknown>,
    /** Host memory limits; unset leaves the real defaults. */
    worker: undefined as Record<string, unknown> | undefined,
    replyMessage: vi.fn(async (..._args: any[]) => 'om_reply'),
    sendMessage: vi.fn(async (..._args: any[]) => 'om_top'),
    sendUserMessage: vi.fn(async (..._args: any[]) => 'om_owner_dm'),
    forkWorker: vi.fn(),
    onMissingWorkingDir: vi.fn(async () => true),
    /** Runs between a question being registered and its CLI start. */
    getAvailableBots: vi.fn(async () => [] as never[]),
    /** Questions that show a "processing" reaction. */
    reacting: new Set<string>(),
    /** The owner's answers in the source chat. */
    answer: vi.fn(async (..._args: any[]): Promise<any> => ({ messageId: 'om_answer' })),
    /** The first session write this accepts hits a full disk. */
    failWrite: undefined as ((session: any) => boolean) | undefined,
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});
vi.mock('../src/im/lark/client.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/client.js'),
  replyMessage: mocks.replyMessage,
  sendMessage: mocks.sendMessage,
  sendUserMessage: mocks.sendUserMessage,
  deleteMessage: vi.fn(async () => true),
  addReaction: vi.fn(async () => 'reaction_received'),
  getChatMode: vi.fn(async () => 'group' as const),
  getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
}));
vi.mock('../src/core/worker-pool.js', async () => ({
  ...await vi.importActual<any>('../src/core/worker-pool.js'),
  forkWorker: mocks.forkWorker,
}));
vi.mock('../src/core/session-manager.js', async () => ({
  ...await vi.importActual<any>('../src/core/session-manager.js'),
  getAvailableBots: mocks.getAvailableBots,
  downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
}));
vi.mock('../src/core/owner-bot-user-send.js', async () => ({
  ...await vi.importActual<any>('../src/core/owner-bot-user-send.js'),
  addOwnerReactionViaPrivateBot: vi.fn(async ({ messageId }: any) => {
    mocks.reacting.add(messageId);
    return { ok: true, reactionId: messageId };
  }),
  deleteOwnerReactionViaPrivateBot: vi.fn(async ({ reactionId }: any) => { mocks.reacting.delete(reactionId); return { ok: true }; }),
}));
vi.mock('../src/core/substitute-owner-reply.js', async () => ({
  ...await vi.importActual<any>('../src/core/substitute-owner-reply.js'),
  sendSubstituteOwnerFinal: mocks.answer,
}));
vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return { ...actual, updateSession: (session: any) => {
    if (mocks.failWrite?.(session)) { mocks.failWrite = undefined; throw new Error('disk full'); }
    return actual.updateSession(session);
  } };
});
vi.mock('../src/im/lark/identity-cache.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/identity-cache.js'),
  resolveSender: vi.fn(async (_app: string, openId?: string) => (openId ? { openId, type: 'user' } : undefined)),
}));
vi.mock('../src/services/substitute-chat-trust.js', async () => ({
  ...await vi.importActual<any>('../src/services/substitute-chat-trust.js'),
  resolveSubstituteChatTrust: vi.fn(async () => ({ external: false, trust: 'internal', source: 'chat' })),
}));
vi.mock('../src/global-config.js', async () => {
  const actual = await vi.importActual<any>('../src/global-config.js');
  return { ...actual, readGlobalConfig: (...args: any[]) => ({
    ...actual.readGlobalConfig(...args), personalSubstitute: mocks.personal, ...(mocks.worker && { worker: mocks.worker }),
  }) };
});

import { config } from '../src/config.js';
import { WORKER_EXIT_RUNTIME_RETIRED } from '../src/core/retired-runtime-exit.js';
import { acquireDeviceIsolationFreeze, releaseDeviceIsolationFreeze } from '../src/core/device-isolation-activation.js';
import { registerBot, type BotConfig } from '../src/bot-registry.js';
import { t } from '../src/i18n/index.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_onQueuedActivationSubmitted as onQueuedActivationSubmitted,
  __testOnly_settleFailedSubstituteStart as settleFailedSubstituteStart,
} from '../src/daemon.js';
import { createPersonalSubstituteInboundDelivery, PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import type { PersonalSubstituteUnansweredQuestion } from '../src/core/personal-substitute-intake-health.js';
import { personalSubstituteReactions } from '../src/core/personal-substitute-reactions.js';
import { reportUndeliveredQuestion, setSubstituteUnansweredReporter } from '../src/core/personal-substitute-start-failure.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import { resolveEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { downloadResources, getSessionWorkingDir, restoreActiveSessions } from '../src/core/session-manager.js';
import { hasUnsettledIdleSuspendState } from '../src/core/idle-worker-sweeper.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { resolveColdDefault } from '../src/core/session-working-dir.js';
import { sessionCloseBusyState } from '../src/core/session-close-busy.js';
import { __testOnly_resetSessionTurnQueues, runSessionTurn } from '../src/core/session-turn-queue.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import { initWorkerPool, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import * as sessionStore from '../src/services/session-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { reconcileExecutionCapacityWorkerExit } from '../src/services/execution-capacity.js';
import { discardUnsentInputs, hasUnsentInputs, removeTakenUnsentInputs, saveUnsentInputs, settleTakenUnsentInputs, takeUnsentInputs, unsentInputJournalFile } from '../src/services/unsent-input-journal.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const actualPool = await vi.importActual<typeof import('../src/core/worker-pool.js')>('../src/core/worker-pool.js');

const APP = 'cli_substitute_start';
const OWNER = 'ou_start_owner';
const PEER = 'ou_start_peer';
const WORK = join(mocks.dataDir, 'work');
const GONE = join(mocks.dataDir, 'gone_dir');

type Source = 'group' | 'p2p' | 'plugin';
/** New for every case: what became of a question is remembered per chat and message. */
const CHAT = {} as Record<Source, string>;
let cases = 0;

const reports: PersonalSubstituteUnansweredQuestion[] = [];
/** Inputs a CLI actually received, in order. */
const started: Array<{ ds: DaemonSession; turnId?: string; text: string }> = [];
/** What the next starts do instead of succeeding. */
const failures: Array<() => boolean> = [];
let dedup = new PersonalSubstituteMessageDedupLedger();

const fakeProcess = (onMessage: (message: any) => void): any => {
  const received: any[] = [];
  return Object.assign(new EventEmitter(), {
    killed: false, connected: true, kill: vi.fn(), pid: DEAD_PID, received,
    send: (message: any, ...rest: any[]) => { received.push(message); onMessage(message); rest.at(-1)?.(null); return true; },
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
};
/** A daemon restart starts its workers through the real forkWorker. */
function spawnProcess(): any {
  failures.shift()?.();
  let ds: DaemonSession | undefined;
  return fakeProcess(message => {
    if (message.type === 'init') {
      ds = [...activeSessions.values()].find(candidate => candidate.session.sessionId === message.sessionId);
      if (ds) started.push({ ds, turnId: message.turnId, text: message.prompt });
    }
    if (ds) acknowledge(ds);
  });
}
function startWorker(ds: DaemonSession, input: unknown, turn: any, options: any = {}): boolean {
  const failure = failures.shift();
  if (failure) return failure();
  if (!existsSync(getSessionWorkingDir(ds))) return actualPool.forkWorker(ds, input as any, turn, options);
  ds.worker = fakeProcess(() => acknowledge(ds));
  started.push({ ds, turnId: turn?.turnId, text: typeof input === 'string' ? input : (input as any).content });
  options.onAdmission?.('accepted');
  acknowledge(ds);
  return true;
}
/** The CLI reports that it took the journaled input. */
function acknowledge(ds: DaemonSession): void {
  setTimeout(() => {
    const activationToken = ds.session.queuedActivationToken;
    // A restart, or the next case, has replaced this daemon's sessions.
    if (activationToken && [...activeSessions.values()].includes(ds)) {
      void actualPool.handleQueuedActivationSubmittedAck({
        ds, msg: { sessionId: ds.session.sessionId, activationToken }, tag: 'test',
        ownsLifecycleMutation: () => true,
        workerGeneration: ds.workerGeneration ?? ds.session.workerGeneration ?? 0,
        updateSession: sessionStore.updateSession,
        onQueuedActivationSubmitted,
      });
    }
  }, 0);
}
/** Feedback storage is being migrated: no CLI may start meanwhile. */
const maintenance = (on: boolean): void => {
  const file = join(config.session.dataDir, 'feedback-maintenance.json');
  if (on) writeFileSync(file, JSON.stringify({ migrationId: 'm', state: 'draining', generation: 1, participants: [], blockers: [] }));
  else rmSync(file, { force: true });
};
const throwOnce = () => failures.push(() => { throw new Error('worker start broke'); });
/** Answered (by this CLI input) or handed to the owner: never neither, never both. */
const handled = () => [
  ...started.flatMap(start => [start.turnId, ...sent(start.ds)]), ...reports.map(report => report.messageId),
].sort();
/** Nothing is left that a restart or a later message could still be waiting behind. */
function expectNothingHeld(): void {
  for (const row of rows()) {
    expect([row.queued ?? false, row.queuedActivationPending, row.queuedActivationTail, row.pendingRepoSetup])
      .toEqual([false, undefined, undefined, undefined]);
  }
}
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}
function loseWorker(ds: DaemonSession): void {
  ds.worker = null;
  ds.hasHistory = true;
  actualPool.reconcileQueuedActivationOnWorkerDetach(ds);
}

function inbound(source: Source, messageId: string, extra: { text?: string; sender?: string } = {}) {
  const chatId = CHAT[source];
  const openId = extra.sender ?? PEER;
  const dm = source !== 'group';
  const text = `ask ${extra.text ?? messageId}`;
  return {
    eventId: messageId, providerMessageId: messageId, openMessageId: messageId,
    chatId, providerChatId: chatId, openChatId: chatId, chatName: `chat ${source}`,
    chatType: dm ? 'p2p' as const : 'group' as const, chatMode: dm ? 'direct' as const : 'group' as const,
    // Colleagues' DMs are read natively; the plugin is the route for outside people.
    isExternal: source === 'plugin', hasAttachments: false, createdAtMs: Date.now(),
    sender: { openId, senderType: 'user' as const, isSelf: openId === OWNER },
    ...(dm ? { p2pPeer: { chatId, peerOpenId: openId, isOwnerSelfChat: false, isExternal: source === 'plugin' } } : {}),
    mentions: dm ? [] : [{ openId: OWNER, isSelf: true, name: 'Owner' }],
    text: dm ? text : `@Owner ${text}`,
  };
}

function useSource(source: Source, patch: Record<string, unknown> = {}): void {
  for (const key of Object.keys(mocks.personal)) delete mocks.personal[key];
  Object.assign(mocks.personal, {
    enabled: true, targetBotAppId: APP, targets: [{ openId: OWNER, name: 'Owner' }], chatScope: 'all',
    enableDm: true, triggerPrefixes: ['ask'], transport: 'platform',
    ...(source === 'plugin' ? { inboundTransport: 'plugin', allowExternal: true } : {}), ...patch,
  });
}

async function ask(source: Source, messageId: string, extra: Parameters<typeof inbound>[2] & { asReply?: true } = {}): Promise<void> {
  const deliver = createPersonalSubstituteInboundDelivery({
    larkAppId: APP,
    resolveMode: () => resolveEffectiveSubstituteMode(APP),
    // `asReply`: the session was still there when the question was routed, and is gone now.
    ownsSession: anchor => extra.asReply === true || activeSessions.has(sessionKey(anchor, APP)),
    handleNewTopic, handleThreadReply,
    admissionDeps: { dedup, isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined },
  });
  await deliver(inbound(source, messageId, extra) as any, {
    self: { openId: OWNER },
    ...(mocks.personal.inboundTransport === 'plugin' ? { pluginId: 'reader' } : source === 'group' ? { nativeGroup: true } : { nativeP2p: true }),
  } as any);
}

const BOT_GROUP = 'oc_start_bot_group';
/** The Bot is a member of this group and read the question from its own event stream. */
async function askBotGroup(messageId: string, text = messageId): Promise<void> {
  const promptText = text.startsWith('/') ? text : `ask ${text}`;
  const data = {
    sender: { sender_id: { open_id: PEER }, sender_type: 'user' },
    message: {
      message_id: messageId, chat_id: BOT_GROUP, chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: promptText }), mentions: [], create_time: String(Date.now()),
    },
  };
  const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(BOT_GROUP, 'read-only');
  const ctx = {
    runtimeRoutingAnchor, personalSubstituteSessionLane: 'read-only',
    chatId: BOT_GROUP, messageId, chatType: 'group', scope: 'chat', anchor: BOT_GROUP, larkAppId: APP,
    regularGroupTopLevel: true,
    substituteTrigger: {
      target: { openId: OWNER, name: 'Owner' }, disclosure: 'none', replyAsOwner: true, promptText, personalSubstitute: true,
      personalEvidence: {
        chatType: 'group', targetMentioned: true, messageId, sender: { openId: PEER, senderType: 'user' }, gateText: promptText,
      },
      ownerPolicy: { personal: true, transport: 'plugin', personalOwner: { openId: OWNER } },
    },
  };
  await (activeSessions.has(sessionKey(runtimeRoutingAnchor, APP)) ? handleThreadReply : handleNewTopic)(data, ctx as any);
}

/** Above any pid_max, so no process has it. */
const DEAD_PID = 2 ** 22 + 1;

function configure(patch: Partial<BotConfig> = {}): void {
  const bot = registerBot({
    larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER, PEER],
    guestToolPolicy: 'readonly', disableStreamingCard: true, ...patch,
  } as BotConfig);
  bot.resolvedAllowedUsers = [OWNER, PEER];
  bot.botOpenId = 'ou_start_bot';
}

const sentMessages = (ds?: DaemonSession): any[] => ((ds?.worker as any)?.received ?? [])
  .filter((message: any) => message.type === 'message');
const sent = (ds?: DaemonSession): string[] => sentMessages(ds).map(message => message.turnId);
const sessions = () => [...activeSessions.values()];
const rows = () => sessionStore.listSessions().filter(row => row.larkAppId === APP);
/** Anything the Bot tried to say in a chat it does not belong to. */
const sourceMessages = (): any[][] => [
  ...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls, ...mocks.onMissingWorkingDir.mock.calls,
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  for (const dir of [GONE, WORK]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  config.session.dataDir = mkdtempSync(join(mocks.dataDir, 'store-'));
  activeSessions.clear();
  __testOnly_resetSessionTurnQueues();
  sessionStore.init(APP);
  reports.length = started.length = failures.length = 0;
  cases += 1;
  for (const source of ['group', 'p2p', 'plugin'] as const) CHAT[source] = `oc_start_${source}_${cases}`;
  mocks.reacting.clear();
  mocks.failWrite = undefined;
  mocks.worker = undefined;
  dedup = new PersonalSubstituteMessageDedupLedger();
  setSubstituteUnansweredReporter(question => { reports.push(question); });
  // The Bot is not a member of these chats: Lark refuses everything it posts.
  mocks.replyMessage.mockRejectedValue(new Error('bot is not in the chat'));
  mocks.sendMessage.mockRejectedValue(new Error('bot is not in the chat'));
  mocks.forkWorker.mockImplementation(startWorker);
  actualPool.__testOnly_setWorkerSpawner(spawnProcess);
  initWorkerPool({
    sessionReply: vi.fn(async () => { throw new Error('bot is not in the chat'); }),
    getSessionWorkingDir, getActiveCount: () => 1, closeSession: vi.fn(), onMissingWorkingDir: mocks.onMissingWorkingDir,
    onSubstituteStartFailed: (ds: DaemonSession, turnIds: readonly string[], error: unknown) => { void settleFailedSubstituteStart(ds, error, turnIds); },
  } as any);
  setActiveSessionsRegistry(activeSessions);
  configure({ defaultWorkingDir: WORK });
});
afterAll(() => { actualPool.__testOnly_setWorkerSpawner(undefined); rmSync(mocks.dataDir, { recursive: true, force: true }); });

describe('目录不存在', () => {
  it.each<[string, Source, Partial<BotConfig>]>([
    ['无 Bot 群，workingDir', 'group', { workingDir: GONE }],
    ['无 Bot 群，defaultWorkingDir', 'group', { defaultWorkingDir: GONE }],
    ['无 Bot 私聊，workingDir', 'p2p', { workingDir: GONE }],
    ['无 Bot 私聊，defaultWorkingDir', 'p2p', { defaultWorkingDir: GONE }],
    ['插件转来的私聊，defaultWorkingDir', 'plugin', { defaultWorkingDir: GONE }],
    ['开了启动确认卡', 'p2p', { defaultWorkingDir: GONE, topicStartConfirm: true }],
  ])('%s：每条提问都交给机主，不往源会话发消息、不留会话；目录恢复后照常启动', async (_name, source, bot) => {
    useSource(source, { dmReplyMode: 'thread' });
    configure(bot);

    await ask(source, 'om_first');
    await ask(source, 'om_second');

    expect(reports.map(report => [report.messageId, report.chatName])).toEqual([
      ['om_first', `chat ${source}`], ['om_second', `chat ${source}`],
    ]);
    for (const report of reports) expect(report.reason).toContain(GONE);
    expect(sourceMessages()).toEqual([]);
    expect(sessions()).toEqual([]);
    expect(rows()).toEqual([]);

    mkdirSync(GONE, { recursive: true });
    await ask(source, 'om_third');

    expect(started.map(start => start.turnId)).toEqual(['om_third']);
    expect(getSessionWorkingDir(started[0]!.ds)).toBe(GONE);
    expect(reports).toHaveLength(2);
  });

  it.each<[string, Partial<BotConfig>]>([
    ['defaultWorkingDir', { defaultWorkingDir: GONE }], ['workingDir', { workingDir: GONE }],
  ])('会话刚消失、按跟帖新建会话时也一样（%s）', async (_name, bot) => {
    useSource('group');
    configure(bot);
    await ask('group', 'om_first', { asReply: true });
    expect(reports.map(report => report.messageId)).toEqual(['om_first']);
    expect(rows()).toEqual([]);
    mkdirSync(GONE);
    await ask('group', 'om_second', { asReply: true });
    expect(started.map(start => start.turnId)).toEqual(['om_second']);
    expect(getSessionWorkingDir(started[0]!.ds)).toBe(GONE);
    expect(sourceMessages()).toEqual([]);
  });

  it('还留着没处理的提问时目录被删：每条只告诉机主一次', async () => {
    useSource('group');
    await ask('group', 'om_a');
    started[0]!.ds.initialStartPending = true; // the CLI has not confirmed its first input yet
    await ask('group', 'om_b');
    loseWorker(started[0]!.ds);
    rmSync(WORK, { recursive: true });
    await ask('group', 'om_c');
    expect(reports.map(report => report.messageId)).toEqual(['om_b', 'om_c']);
    for (const report of reports) expect(report.reason).toContain(WORK);
    expectNothingHeld();
  });

  it('会话运行过、目录后来被删：只告诉机主，会话保留；目录恢复后在原会话继续', async () => {
    useSource('group');
    await ask('group', 'om_before');
    loseWorker(started[0]!.ds);
    rmSync(WORK, { recursive: true });

    await ask('group', 'om_gone');

    expect(reports.map(report => report.messageId)).toEqual(['om_gone']);
    expect(reports[0]!.reason).toContain(WORK);
    expect(sourceMessages()).toEqual([]);
    expectNothingHeld();

    mkdirSync(WORK);
    await ask('group', 'om_back');
    expect(started.map(start => start.turnId)).toEqual(['om_before', 'om_back']);
    expect(started[1]!.ds).toBe(started[0]!.ds);
    expect(rows()).toHaveLength(1);
  });

  it('次要的 workingDirs 失效不影响启动', async () => {
    useSource('p2p');
    configure({ workingDir: WORK, workingDirs: [GONE] } as Partial<BotConfig>);
    await ask('p2p', 'om_first');
    expect(started.map(start => start.turnId)).toEqual(['om_first']);
    expect(reports).toEqual([]);
  });
});

describe('没有钉目录', () => {
  const routes: Array<[string, { asReply?: true }]> = [['新话题', {}], ['跟帖', { asReply: true }]];

  it.each(routes)('目录里有仓库、开了启动确认卡，也直接启动，不等人选（%s）', async (_route, route) => {
    useSource('plugin');
    configure({ workingDir: WORK, topicStartConfirm: true });
    mkdirSync(join(WORK, 'repo', '.git'), { recursive: true });
    writeFileSync(join(WORK, 'repo', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await ask('plugin', 'om_a', route);
    expect(started.map(start => start.turnId)).toEqual(['om_a']);
    expect(getSessionWorkingDir(started[0]!.ds)).toBe(WORK);
    expect(sourceMessages()).toEqual([]);
  });

  it.each(routes)('在默认目录启动，默认目录换了以后跟着换（%s）', async (_route, route) => {
    useSource('group');
    configure({ workingDir: WORK });
    mocks.forkWorker.mockImplementation(actualPool.forkWorker);
    await ask('group', 'om_a', route);
    expect(getSessionWorkingDir(started[0]!.ds)).toBe(WORK);
    const moved = join(mocks.dataDir, 'moved');
    mkdirSync(moved, { recursive: true });
    configure({ workingDir: moved });
    expect(resolveColdDefault(started[0]!.ds, getSessionWorkingDir)).toBe(moved);
  });
});

describe('CLI 启动失败', () => {
  const refusals: Array<[string, () => void]> = [
    ['抛错', throwOnce],
    ['被拒绝', () => { failures.push(() => false); }],
  ];
  const withoutPin: Partial<BotConfig> = { workingDir: WORK };

  for (const [how, fail] of refusals) {
    it.each<[Source, string, Partial<BotConfig>]>([
      ['group', '默认目录', { defaultWorkingDir: WORK }], ['group', '只有 workingDir', withoutPin],
      ['p2p', '默认目录', { defaultWorkingDir: WORK }], ['p2p', '只有 workingDir', withoutPin],
      ['plugin', '默认目录', { defaultWorkingDir: WORK }], ['plugin', '只有 workingDir', withoutPin],
    ])(`${how}（%s，%s）：同一条重投能在同一个会话里重新启动，开场和正常启动一样`, async (source, _dir, bot) => {
      useSource(source);
      configure(bot);
      await ask(source, 'om_a', { text: 'healthy' });
      const healthy = started.pop()!;
      const normalize = (start: typeof healthy) => start.text.replaceAll(start.ds.session.sessionId, '<sid>');
      sessionStore.closeSession(healthy.ds.session.sessionId);
      activeSessions.clear();
      dedup = new PersonalSubstituteMessageDedupLedger();

      fail();
      // Rejecting is what makes the reader deliver the question again.
      await expect(ask(source, 'om_a', { text: 'healthy' })).rejects.toThrow();
      expectNothingHeld();
      await ask(source, 'om_a', { text: 'healthy' });

      expect(started.map(start => start.turnId)).toEqual(['om_a']);
      expect(normalize(started[0]!)).toBe(normalize(healthy));
      expect(rows().filter(row => row.status === 'active')).toHaveLength(1);
      expect(rows()).toHaveLength(2);
      expect(reports).toEqual([]);
      expect(sourceMessages()).toEqual([]);
    });
  }

  it('失败的那条不再重投时，下一条提问照常启动，且不带上失败的那条', async () => {
    useSource('group');
    throwOnce();
    await expect(ask('group', 'om_lost')).rejects.toThrow();
    // Nothing of it stays behind to keep the session from being closed or reclaimed.
    expect(sessionCloseBusyState(sessions()[0]!)).toBeUndefined();
    expect(hasUnsettledIdleSuspendState(sessions()[0]!)).toBe(false);
    await ask('group', 'om_next');
    expect(started.map(start => start.turnId)).toEqual(['om_next']);
    expect(started[0]!.text).not.toContain('om_lost');
  });

  it('开场里带使用说明的 CLI：失败的开场重来时说明还在，已经聊过的会话不再重复', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, cliId: 'codex', cliPathOverride: join(WORK, 'codex'), guestToolPolicy: 'off' } as Partial<BotConfig>);
    const text = async (messageId: string, fail?: () => void) => {
      const question = () => ask('group', messageId, { sender: OWNER, text: 'same' });
      if (fail) { fail(); await expect(question()).rejects.toThrow(); }
      await question();
      const { ds, text: input } = started.at(-1)!;
      loseWorker(ds);
      return input.replaceAll(ds.session.sessionId, '<sid>').replaceAll(messageId, '<mid>');
    };
    const [opening, followUp] = [await text('om_guide_a'), await text('om_guide_b')];
    expect(opening).not.toBe(followUp);
    expect(await text('om_guide_c', throwOnce)).toBe(followUp);
    sessionStore.closeSession(started[0]!.ds.session.sessionId);
    activeSessions.clear();
    expect(await text('om_guide_d', throwOnce)).toBe(opening);
  });

  it('启动期间又来两条：它们已在源头结算，启动失败后交给机主，不留在队列里', async () => {
    useSource('plugin');
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    throwOnce();
    const opening = ask('plugin', 'om_a');
    await until(() => !!proceed);
    await ask('plugin', 'om_b');
    await ask('plugin', 'om_c');
    proceed();
    await expect(opening).rejects.toThrow();

    expect(reports.map(report => [report.messageId, report.chatName])).toEqual([
      ['om_b', 'chat plugin'], ['om_c', 'chat plugin'],
    ]);
    expectNothingHeld();

    await ask('plugin', 'om_a');
    await ask('plugin', 'om_d');
    expect(started.map(start => start.turnId)).toEqual(['om_a']);
    expect(started[0]!.text).not.toMatch(/om_[bc]/);
    expect(reports).toHaveLength(2);
  });

  /** An opening that is about to fail, with one question still being prepared behind it. */
  async function failWithFollowerInPreparation() {
    useSource('plugin');
    let proceed!: () => void;
    let prepared!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    const opening = ask('plugin', 'om_a');
    await until(() => !!proceed);
    const [ds] = sessions();
    void runSessionTurn(ds!.session.sessionId, () => new Promise<void>(resolve => { prepared = resolve; }));
    const follower = ask('plugin', 'om_b');
    throwOnce();
    proceed();
    await until(() => failures.length === 0);
    await new Promise(resolve => setTimeout(resolve, 5));
    return { ds: ds!, finish: async () => {
      prepared();
      await expect(opening).rejects.toThrow();
      await follower;
    } };
  }

  it('启动失败时还在准备的提问也一起交给机主', async () => {
    const { finish } = await failWithFollowerInPreparation();
    await finish();
    expect(reports.map(report => report.messageId)).toEqual(['om_b']);
    expectNothingHeld();
  });

  it('收尾期间 CLI 已由别处启动：排队的提问留给它，不交给机主', async () => {
    const { ds, finish } = await failWithFollowerInPreparation();
    ds.worker = fakeProcess(() => {});
    await finish();
    expect(reports).toEqual([]);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_b']);
  });

  it('会话在启动时被关闭：排队的提问随会话结束，不再打扰机主', async () => {
    useSource('plugin');
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    failures.push(() => {
      sessionStore.closeSession(sessions()[0]!.session.sessionId);
      activeSessions.clear();
      throw new Error('worker start broke');
    });
    const opening = ask('plugin', 'om_a');
    await until(() => !!proceed);
    await ask('plugin', 'om_b');
    proceed();
    await expect(opening).rejects.toThrow();
    expect(reports).toEqual([]);
  });

  it('交给机主的提问不再显示“处理中”', async () => {
    useSource('plugin');
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    throwOnce();
    const opening = ask('plugin', 'om_face_a');
    await until(() => !!proceed);
    await ask('plugin', 'om_face_b');
    await until(() => mocks.reacting.has('om_face_b'));
    proceed();
    await expect(opening).rejects.toThrow();
    expect(reports.map(report => report.messageId)).toEqual(['om_face_b']);
    await until(() => !mocks.reacting.has('om_face_b'));
  });

  it('已经停掉的排队提问不交给机主', async () => {
    useSource('plugin');
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    throwOnce();
    const opening = ask('plugin', 'om_a');
    await until(() => !!proceed);
    await ask('plugin', 'om_b');
    await ask('plugin', 'om_c');
    sessions()[0]!.session.cancelledActivationTurnIds = ['om_b'];
    proceed();
    await expect(opening).rejects.toThrow();
    expect(reports.map(report => report.messageId)).toEqual(['om_c']);
  });

  it('放弃排队的提问时写盘失败：不告诉机主，提问留着随下一次启动处理', async () => {
    useSource('plugin');
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    throwOnce();
    const opening = ask('plugin', 'om_a');
    await until(() => !!proceed);
    await ask('plugin', 'om_b');
    mocks.failWrite = session => !session.queuedActivationTail?.length;
    proceed();
    await expect(opening).rejects.toThrow();
    expect(mocks.failWrite).toBeUndefined();
    expect(reports).toEqual([]);

    await ask('plugin', 'om_c');
    await until(() => handled().length === 2 && !sessions()[0]!.session.queuedActivationPending);
    expect(handled()).toEqual(['om_b', 'om_c']);
    expectNothingHeld();
  });

  it('提问在启动失败的同时到达：不是被处理就是交给机主', async () => {
    useSource('group');
    const late: Array<Promise<void>> = [];
    failures.push(() => {
      late.push(ask('group', 'om_b'), ask('group', 'om_c'));
      throw new Error('worker start broke');
    });
    await expect(ask('group', 'om_a')).rejects.toThrow();
    await Promise.all(late);
    await ask('group', 'om_a');
    await until(() => handled().length === 3);
    expect(handled()).toEqual(['om_a', 'om_b', 'om_c']);
    expectNothingHeld();
  });

  it.each(['claude-code', 'codex-app'] as const)('worker 退出后留着未提交的提问，下一次启动又失败：全部交给机主，之后照常（%s）', async cliId => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, cliId } as Partial<BotConfig>);
    await ask('group', 'om_a');
    const { ds } = started[0]!;
    ds.initialStartPending = true; // the CLI has not confirmed its first input yet
    await ask('group', 'om_b');
    loseWorker(ds);
    expect(ds.session.queuedActivationTurnId).toBe('om_b');

    throwOnce();
    await ask('group', 'om_c').catch(() => {});

    expect(reports.map(report => report.messageId)).toEqual(['om_b', 'om_c']);
    expectNothingHeld();
    expect(ds.session.codexAppDispatchLedger ?? []).toEqual([]);

    await ask('group', 'om_d');
    expect(started.map(start => start.turnId)).toEqual(['om_a', 'om_d']);
    expect(started[1]!.text).not.toMatch(/om_[bc]/);
  });

  it('CLI 升级后换新进程时启动失败：留着的提问随下一条一起处理', async () => {
    useSource('group');
    await ask('group', 'om_a');
    const { ds } = started[0]!;
    await new Promise(resolve => setTimeout(resolve, 5)); // om_a's own confirmation
    ds.worker = fakeProcess(() => {});
    ds.initialStartPending = true; // the CLI has not confirmed its first input yet
    await ask('group', 'om_b');
    await ask('group', 'om_c');
    ds.session.queuedActivationTail![0]!.ownerRuntime = 'new';
    mocks.forkWorker.mockImplementation(actualPool.forkWorker);
    throwOnce();
    acknowledge(ds); // om_b is taken, and the old CLI exits
    ds.worker = null;
    await until(() => failures.length === 0);

    await ask('group', 'om_d');
    await until(() => handled().includes('om_d'));
    expect(started.map(start => start.turnId)).toEqual(['om_a', 'om_c']);
    expect(sent(ds)).toEqual(['om_d']);
    expect(reports).toEqual([]);
  });

  it('机主会话和只读访客会话同时失败：互不影响，各自重投都能启动', async () => {
    useSource('group');
    throwOnce();
    throwOnce();
    const results = await Promise.allSettled([
      ask('group', 'om_owner', { sender: OWNER }), ask('group', 'om_peer'),
    ]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    await Promise.all([ask('group', 'om_owner', { sender: OWNER }), ask('group', 'om_peer')]);
    expect(started.map(start => start.turnId).sort()).toEqual(['om_owner', 'om_peer']);
    expect(started[0]!.ds).not.toBe(started[1]!.ds);
    expect(rows()).toHaveLength(2);
    expect(reports).toEqual([]);
  });

  it('失败的会话随后被关闭：下一条提问新开会话', async () => {
    useSource('group');
    throwOnce();
    await expect(ask('group', 'om_a')).rejects.toThrow();
    const [ds] = sessions();
    sessionStore.closeSession(ds!.session.sessionId);
    activeSessions.clear();
    await ask('group', 'om_b');
    expect(started.map(start => start.turnId)).toEqual(['om_b']);
    expect(started[0]!.ds).not.toBe(ds);
  });

  it('启动过程中会话被关闭：这条提问就此结束，不重开会话', async () => {
    useSource('group');
    failures.push(() => {
      const [ds] = sessions();
      sessionStore.closeSession(ds!.session.sessionId);
      activeSessions.clear();
      return false;
    });
    await ask('group', 'om_a');
    expect(sessions()).toEqual([]);
    expect(rows()).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it.each(refusals)('自动建 worktree 之后启动%s：等在后面的提问也一起交给机主，下一条重新开始', async (_how, fail) => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, defaultWorkingDirAutoWorktree: true } as Partial<BotConfig>);
    fail();
    await ask('group', 'om_a');
    await ask('group', 'om_b');
    await until(() => reports.length === 2);

    expect(reports.map(report => report.messageId).sort()).toEqual(['om_a', 'om_b']);
    expect(sourceMessages()).toEqual([]);
    expectNothingHeld();

    await ask('group', 'om_c');
    await until(() => started.length === 1);
    expect(started[0]!.text).toContain('om_c');
    expect(started[0]!.text).not.toMatch(/om_[ab]/);
  });

  it.each<[string, Partial<BotConfig>]>([
    ['默认目录', { defaultWorkingDir: WORK }], ['只有 workingDir', withoutPin],
  ])('daemon 重启时还留着提问（%s）：能启动就处理，又失败就交给机主，之后照常', async (_dir, bot) => {
    useSource('group');
    configure(bot);
    const restart = async () => { activeSessions.clear(); sessionStore.init(APP); await restoreActiveSessions(activeSessions); };
    const park = async (messageId: string) => {
      const { ds } = started.at(-1)!;
      ds.initialStartPending = true; // the CLI has not confirmed its input yet
      await ask('group', messageId);
      loseWorker(ds);
    };
    await ask('group', 'om_a');
    await park('om_b');
    await restart();
    expect(started.map(start => start.turnId)).toEqual(['om_a', 'om_b']);
    await until(() => !started[1]!.ds.session.queuedActivationPending);

    await park('om_c');
    throwOnce();
    await restart();
    expect(reports.map(report => report.messageId)).toEqual(['om_c']);
    expectNothingHeld();

    await ask('group', 'om_d');
    expect(started.map(start => start.turnId)).toEqual(['om_a', 'om_b', 'om_d']);
    expect(rows()).toHaveLength(1);
  });
});

describe('启动被接受之后才失败', () => {
  /** A worker of the real forkWorker. It confirms only what it was sent, and nothing once it is gone. */
  interface Cli extends EventEmitter {
    received: any[];
    report(type: string, fields?: object): void;
    confirm(): void;
    /** The CLI process is up, which settles the restart that started it; its exit is then an event of that process. */
    running(): Promise<void>;
    /** The CLI process, restarted if that was asked for, is gone. */
    crashed(exit: object): Promise<void>;
    exit(code?: number): void;
  }
  const clis: Cli[] = [];
  const replies = vi.fn(async (..._args: any[]) => { throw new Error('bot is not in the chat'); });
  afterEach(() => {
    expect(replies.mock.calls.filter(([anchor]) => anchor !== BOT_GROUP), 'posted where the Bot is not a member').toEqual([]);
  });
  /** Questions a CLI was given, in order. */
  const taken = (from = clis) => from.flatMap(cli => cli.received).filter(message => message.type === 'init' || message.type === 'message')
    .flatMap(message => String(message.prompt || message.content || '').match(/(?<=<<)om_\w+/g) ?? []);
  const put = (source: Source, messageId: string) => ask(source, messageId, { text: `<<${messageId}>>` });
  const told = () => reports.map(report => report.messageId).sort();
  /** Private messages to the owner other than the unanswered questions. */
  const notices: string[] = [];
  let shuttingDown = false;
  const lowMemory = (minAvailableMemoryBytes = 2 ** 52) => {
    mocks.worker = { memoryAdmissionEnabled: true, minAvailableMemoryBytes, maxMemoryFullAvg10: 100 };
  };
  const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
  /** The plugin reads the group and sends the answers, without a request id to repeat one by. */
  const viaPlugin = { transport: 'plugin', inboundTransport: 'plugin' };

  function spawnCli(): any {
    failures.shift()?.();
    let scope: WorkerSessionEventScope | undefined;
    let alive = true;
    let confirmed = 0;
    let restart: string | undefined;
    const settleRestart = (status: 'succeeded' | 'failed') => {
      if (restart) cli.report('restart_result', { attemptId: restart, status });
      restart = undefined;
    };
    const launch = async () => {
      const { bindingId, physicalId } = scope!.beginRuntime(restart);
      cli.report('runtime_binding_started', { bindingId, operationId: restart });
      await settle();
      cli.report('runtime_binding', { bindingId, operationId: restart, identity: { backend: 'tmux', physicalId, proof: 'opaque' } });
      await settle();
    };
    const executions = new Map<string, any>();
    const tokens: string[] = [];
    const received: any[] = [];
    const cli = Object.assign(new EventEmitter(), {
      killed: false, connected: true, pid: DEAD_PID, received, stdout: new EventEmitter(), stderr: new EventEmitter(),
      send: (message: any, ...rest: any[]) => {
        if (!alive) { rest.at(-1)?.(new Error('channel closed')); return false; }
        received.push(message);
        if (message.sessionContract) scope = new WorkerSessionEventScope(message.sessionContract.session, message.sessionContract.worker);
        if (message.type === 'runtime_contract_assigned') scope!.assign(message.bindingId, message.runtime);
        if (message.type === 'init') restart = message.restartAttemptId;
        if (message.type === 'restart') restart = message.attemptId;
        if (message.queuedActivationToken) tokens.push(message.queuedActivationToken);
        if (message.sessionCommand?.execution) executions.set(message.turnId, message.sessionCommand.execution);
        rest.at(-1)?.(null);
        return true;
      },
      report: (type: string, fields: { turnId?: string } = {}) => {
        const binding = scope!.currentBinding();
        const execution = type.startsWith('turn_') ? executions.get(fields.turnId!) : undefined;
        const sessionContract = binding ? scope!.run(binding, () => scope!.envelope(), execution) : scope!.envelope();
        cli.emit('message', { type, sessionId: received[0].sessionId, sessionContract, ...fields });
      },
      confirm: () => {
        for (const { turnId } of received.slice(confirmed)) if (turnId) cli.report('turn_input_committed', { turnId });
        confirmed = received.length;
        for (const activationToken of tokens.splice(0)) cli.report('queued_activation_submitted', { activationToken });
      },
      running: async () => { await launch(); settleRestart('succeeded'); },
      crashed: async (exit: object) => {
        if (restart) await launch();
        settleRestart('failed');
        cli.report('claude_exit', { signal: null, ...exit });
      },
      exit: (code = 1) => { alive = cli.connected = false; cli.emit('exit', code, null); },
      kill: () => { cli.killed = true; if (alive) setTimeout(() => cli.exit(), 0); return true; },
    });
    clis.push(cli);
    return cli;
  }
  /** Exits as the worker reports them: its replacement CLI was never given the turn. */
  async function crash(cli: Cli, turnId: string | undefined, exit: object, times: number): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      await cli.crashed({ ...exit, ...(i === 0 && { turnId }) });
      await settle();
    }
  }
  /** The CLI runs and has confirmed its opening question. */
  async function working(source: Source, messageId: string): Promise<DaemonSession> {
    await put(source, messageId);
    const cli = clis.at(-1)!;
    await cli.running();
    cli.report('ready', { port: 4000, token: 'test' });
    cli.confirm();
    await settle();
    return sessions().at(-1)!;
  }
  /** The CLI finished this question. */
  const answer = (cli: Cli, turnId: string, fields: object = {}) => cli.report('final_output', {
    turnId, lastUuid: `uuid_${turnId}`, kind: 'bridge', content: `answer to ${turnId}`, ...fields,
  });
  /** A new daemon process knows only what was saved. */
  const forgetTurns = () => (personalSubstituteReactions as unknown as { turns: Map<string, unknown> }).turns.clear();
  async function restartDaemon(): Promise<void> {
    forgetTurns();
    activeSessions.clear();
    sessionStore.init(APP);
    await restoreActiveSessions(activeSessions);
  }
  /** Whether the terminal of every CLI is still there. */
  function terminals(state: 'exists' | 'missing' | 'unknown') {
    const now = { state };
    const spies = [
      vi.spyOn(TmuxBackend, 'killSession').mockReturnValue(undefined),
      vi.spyOn(TmuxBackend, 'probeSessionForTeardown').mockImplementation(() => now.state),
      vi.spyOn(TmuxBackend, 'probeSession').mockImplementation(() => now.state),
    ];
    onTestFinished(() => { for (const spy of spies) spy.mockRestore(); });
    return now;
  }
  /** The CLI has `first` but has not confirmed it, so `next` waits in the session. */
  async function park(source: Source, first: string, next: string): Promise<DaemonSession> {
    await put(source, first);
    const [ds] = sessions();
    ds!.initialStartPending = true;
    await put(source, next);
    return ds!;
  }

  beforeEach(() => {
    clis.length = notices.length = 0;
    shuttingDown = false;
    vi.stubEnv('BOTMUX_WORKER_MEMORY_ADMISSION_ENABLED', undefined);
    mocks.forkWorker.mockImplementation(actualPool.forkWorker);
    actualPool.__testOnly_setWorkerSpawner(spawnCli);
    initWorkerPool({
      sessionReply: replies, getSessionWorkingDir, getActiveCount: () => 1, closeSession: vi.fn(),
      onMissingWorkingDir: mocks.onMissingWorkingDir, onQueuedActivationSubmitted,
      onSubstituteStartFailed: (ds: DaemonSession, turnIds: readonly string[], error: unknown) => { void settleFailedSubstituteStart(ds, error, turnIds); },
      onSubstituteQuestionUndelivered: reportUndeliveredQuestion,
      notifyOwner: async (_app: string, content: string) => { notices.push(content); return true; },
      isShuttingDown: () => shuttingDown,
    } as any);
    return () => { vi.unstubAllEnvs(); };
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('主机内存不足：由读取方再投，内存恢复后只处理一次（%s）', async source => {
    useSource(source);
    lowMemory();
    await expect(put(source, 'om_a')).rejects.toThrow();
    expect(reports).toEqual([]);
    expectNothingHeld();

    mocks.worker = undefined;
    await put(source, 'om_a');
    await put(source, 'om_b');
    await until(() => taken().length === 2);
    expect(taken()).toEqual(['om_a', 'om_b']);
    expect(replies).not.toHaveBeenCalled();
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('提问没能存进运行中会话的队列：由读取方再投（%s）', async source => {
    useSource(source);
    await put(source, 'om_a');
    // The CLI has not confirmed its opening, so the next question is queued.
    Object.assign(sessions()[0]!.session, { queuedActivationPending: true, queuedActivationToken: 'opening' });
    mocks.failWrite = session => !!session.queuedActivationTail?.length;
    await expect(put(source, 'om_b')).rejects.toThrow();
    expect(mocks.failWrite).toBeUndefined();

    await put(source, 'om_b');
    expect(rows()[0]!.queuedActivationTail!.map(entry => entry.turnId)).toEqual(['om_b']);
    expect(reports).toEqual([]);
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('CLI 没就绪就退出：在它那里的和排在后面的提问都交给机主，下一条重新启动（%s）', async source => {
    useSource(source);
    await park(source, 'om_a', 'om_b');
    clis[0]!.report('error', { message: 'spawn claude ENOENT', turnId: 'om_a' });
    await settle();
    clis[0]!.exit();
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_a', 'om_b']);
    // The plugin's second question went straight to the CLI, which never confirmed it.
    for (const { messageId, reason } of reports) {
      if (source !== 'plugin' || messageId === 'om_a') expect(reason).toContain('ENOENT');
    }
    expectNothingHeld();

    await put(source, 'om_c');
    expect(clis).toHaveLength(2);
    expect(taken([clis[1]!])).toEqual(['om_c']);
    await settle();
    expect(reports).toHaveLength(2);
    expect([...replies.mock.calls, ...sourceMessages()]).toEqual([]);
  });

  it('worker 进程没能创建：它的和排在后面的提问都交给机主，下一条重新启动', async () => {
    useSource('group');
    await park('group', 'om_a', 'om_b');
    clis[0]!.emit('error', new Error('spawn E2BIG'));
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_a', 'om_b']);
    await settle();
    expectNothingHeld();
    await put('group', 'om_c');
    expect(taken([clis[1]!])).toEqual(['om_c']);
    expect(replies).not.toHaveBeenCalled();
  });

  it('自动模型池为空：由读取方再投，配好之后照常处理', async () => {
    useSource('group');
    const traex = (models: string[]) => configure({
      defaultWorkingDir: WORK, cliId: 'traex', cliPathOverride: join(WORK, 'traex'), model: 'auto', guestToolPolicy: 'off',
      traexAutoModel: { enabled: true, models },
    } as unknown as Partial<BotConfig>);
    traex([]);
    await expect(ask('group', 'om_pool', { sender: OWNER })).rejects.toThrow();
    expect([clis, reports, replies.mock.calls]).toEqual([[], [], []]);
    traex(['m']);
    await ask('group', 'om_pool', { sender: OWNER });
    expect(clis).toHaveLength(1);
  });

  it('CLI 就绪后退出：没确认的和还排着的提问都交给机主，不再重发', async () => {
    useSource('group');
    await put('group', 'om_a');
    clis[0]!.report('ready', { port: 4000, token: 'test' });
    const [ds] = sessions();
    ds!.initialStartPending = true;
    await put('group', 'om_b');
    await put('group', 'om_c');
    await onQueuedActivationSubmitted(ds!);
    expect(taken()).toEqual(['om_a', 'om_b']);

    clis[0]!.exit();
    await until(() => reports.length === 3);
    await settle();
    expect(told()).toEqual(['om_a', 'om_b', 'om_c']);
    // The CLI had started: no reason may blame its start.
    expect(reports.filter(report => report.reason.includes(t('personal_substitute.start_failed', { error: '' }, 'zh')))).toEqual([]);
    expectNothingHeld();
    await put('group', 'om_d');
    expect(taken()).toEqual(['om_a', 'om_b', 'om_d']);
    expect(replies).not.toHaveBeenCalled();
  });

  it.each(([
    ['接连启动失败', { code: 1, startupFailure: true, canParkDiagnostic: true }, 2],
    ['反复崩溃', { code: 1, canParkDiagnostic: true }, 4],
    ['因确定性错误退出', { code: 127, canParkDiagnostic: true }, 2],
  ] as const).flatMap(([how, exit, times]) => (['group', 'p2p', 'plugin'] as const).map(source => [how, source, exit, times] as const)),
  )('CLI %s后不再重启：它收下的提问各告诉机主一次，下一条用新进程且不带上它们（%s）', async (_how, source, exit, times) => {
    useSource(source);
    await working(source, 'om_a');
    await put(source, 'om_b');
    expect(taken()).toEqual(['om_a', 'om_b']);
    await crash(clis[0]!, 'om_a', exit, times - 1);
    expect(reports).toEqual([]);
    await crash(clis[0]!, undefined, exit, 1);
    expect(told()).toEqual(['om_a', 'om_b']);

    await put(source, 'om_c');
    expect(taken(clis.slice(1))).toEqual(['om_c']);
    await settle();
    expect(told()).toEqual(['om_a', 'om_b']);
    expect([...replies.mock.calls, ...sourceMessages()]).toEqual([]);
  });

  it('不显示“处理中”表情时，CLI 停下也照样告诉机主', async () => {
    useSource('group', { nativeP2pReactionReceipts: false });
    await working('group', 'om_a');
    await crash(clis[0]!, 'om_a', { code: 1 }, 4);
    expect(told()).toEqual(['om_a']);
  });

  it.each([false, true])('CLI 空闲时反复崩溃：已经答完的提问不再打扰机主，下一条照常送到（daemon 重启过：%s）', async restarted => {
    useSource('group');
    await working('group', 'om_a');
    clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'completed' });
    await settle();
    if (restarted) forgetTurns();
    sessions()[0]!.lastScreenStatus = 'idle';
    await crash(clis[0]!, 'om_a', { code: 1, canParkDiagnostic: true }, 4);
    await put('group', 'om_b');
    await settle();
    expect(taken()).toEqual(['om_a', 'om_b']);
    expect(reports).toEqual([]);
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('确认收下提问之后 worker 退出：没答完的都告诉机主，下一条不带上它们（%s）', async source => {
    useSource(source);
    await working(source, 'om_a');
    await put(source, 'om_b');
    clis[0]!.confirm();
    await settle();
    clis[0]!.exit();
    await until(() => reports.length === 2);
    await put(source, 'om_c');
    await settle();
    expect(taken(clis.slice(1))).toEqual(['om_c']);
    expect(told()).toEqual(['om_a', 'om_b']);
  });

  describe('worker 进程没了，CLI 还在终端里跑', () => {
    /** Ends the CLI in the session's terminal. */
    let endCli: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { endCli = vi.spyOn(TmuxBackend, 'killSession').mockReturnValue(undefined); });

    it.each<Source>(['group', 'p2p', 'plugin'])('先结束 CLI 再告诉机主，它不会随后又答出来（%s）', async source => {
      useSource(source);
      await working(source, 'om_a');
      const before: string[][] = [];
      endCli.mockImplementation((() => { before.push(told()); }) as any);
      clis[0]!.exit();
      await until(() => reports.length === 1);
      expect(before.length).toBeGreaterThan(0);
      expect(before.flat()).toEqual([]);
      expect(told()).toEqual(['om_a']);
    });

    it('没有在答的提问：CLI 留着给下一条用', async () => {
      useSource('group');
      await working('group', 'om_a');
      clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'completed' });
      await settle();
      clis[0]!.exit();
      await settle();
      expect(endCli).not.toHaveBeenCalled();
      expect(reports).toEqual([]);
    });

    it('daemon 正在关机：CLI 留给下一个 daemon，不告诉机主', async () => {
      useSource('group');
      await working('group', 'om_a');
      shuttingDown = true;
      clis[0]!.exit(0);
      await settle();
      expect(endCli).not.toHaveBeenCalled();
      expect(reports).toEqual([]);
    });
  });

  it('daemon 重启后 CLI 反复卡死、自动重启也没有恢复：这条交给机主，不往源会话发消息', async () => {
    useSource('group');
    await working('group', 'om_a');
    forgetTurns();
    for (let i = 0; i < 4; i += 1) {
      expect(reports).toEqual([]);
      clis[0]!.report('cli_frozen', { reason: 'stale_busy_unresponsive', screenRevision: i, autoRestartEligible: true, turnId: 'om_a' });
      await settle();
      if (!clis[0]!.received.some(message => message.type === 'restart')) continue;
      await clis[0]!.running();
      await settle();
    }
    await put('group', 'om_b');
    await settle();
    expect(told()).toEqual(['om_a']);
    expect(taken()).toEqual(['om_a', 'om_b']);
    expect([...replies.mock.calls, ...sourceMessages()]).toEqual([]);
  });

  it('CLI 看着像卡死、但可能还在答：只提醒机主去看，不说它没答', async () => {
    useSource('group');
    await working('group', 'om_a');
    clis[0]!.report('cli_frozen', { reason: 'stale_busy_unresponsive', screenRevision: 1, autoRestartEligible: false, turnId: 'om_a' });
    await settle();
    expect(reports).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('chat group');
    answer(clis[0]!, 'om_a');
    await until(() => mocks.answer.mock.calls.length === 1);
    await settle();
    clis[0]!.exit();
    await settle();
    expect([reports, notices.length, replies.mock.calls, sourceMessages()]).toEqual([[], 1, [], []]);
  });

  describe('CLI 重启后不再接着答的提问', () => {
    it.each<[string, object]>([['平台', {}], ['插件', viaPlugin]])('worker 点名的各告诉机主一次；答过的和正在发出的不提（%s代发）', async (_how, route) => {
      useSource('group', route);
      await working('group', 'om_a');
      for (const messageId of ['om_b', 'om_c']) await put('group', messageId);
      clis[0]!.confirm();
      answer(clis[0]!, 'om_a');
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
      let sent!: () => void;
      mocks.answer.mockImplementationOnce(() => new Promise(resolve => { sent = () => resolve({ messageId: 'om_answer_b' }); }));
      answer(clis[0]!, 'om_b');
      await until(() => mocks.answer.mock.calls.length === 2);
      for (let i = 0; i < 2; i += 1) clis[0]!.report('turns_abandoned', { turnIds: ['om_a', 'om_b', 'om_c'] });
      await settle();
      sent();
      await settle();
      clis[0]!.exit();
      await settle();
      expect(told()).toEqual(['om_c']);
    });

    it.each<[string, object, () => Promise<any>, string[]]>([
      ['已经送达', {}, async () => ({ messageId: 'om_answer' }), []],
      ['还没发出去，之后会接着发', {}, () => new Promise(() => {}), []],
      ['没能发出去，机主已经知道', {}, async () => { throw new SubstituteOwnerSendError('lark_send_rejected'); }, []],
      ['还没发出去，而插件不会重发', viaPlugin, () => new Promise(() => {}), ['om_a']],
    ])('回答已经写好（%s）：daemon 重启后 CLI 停下，只有没着落的才说没答', async (_how, route, send, unanswered) => {
      useSource('group', route);
      const ds = await working('group', 'om_a');
      mocks.answer.mockImplementationOnce(send);
      answer(clis[0]!, 'om_a');
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
      forgetTurns();
      ds.lastScreenStatus = undefined;
      clis[0]!.report('turns_abandoned', { turnIds: ['om_a'] });
      await crash(clis[0]!, 'om_a', { code: 1 }, 4);
      expect(told()).toEqual(unanswered);
    });

    it('CLI 没收下的那条：告诉机主，并让 worker 不再重报', async () => {
      useSource('group');
      await working('group', 'om_a');
      clis[0]!.report('user_notify', { kind: 'structured_turn_not_collected', noticeId: 'n1', turnId: 'om_a', message: 'not collected' });
      await settle();
      expect(told()).toEqual(['om_a']);
      expect(clis[0]!.received.at(-1)).toMatchObject({ type: 'structured_turn_not_collected_ack', turnId: 'om_a', noticeId: 'n1' });
      expect(notices).toEqual([]);
    });
  });

  it.each<[string, object]>([
    ['模型或接口报错', { turnFailed: true, turnFailureCode: 'provider_error', content: 'quota exceeded for this key' }],
    ['什么都没输出', { emptyCompletedNotice: true, content: 'finished without any output' }],
  ])('这一轮失败（%s）：把原因告诉机主，不往源会话发消息，daemon 重启后也不再投递', async (_how, fields) => {
    useSource('group');
    const ds = await working('group', 'om_a');
    answer(clis[0]!, 'om_a', fields);
    await until(() => reports.length === 1);
    expect(reports[0]).toMatchObject({ messageId: 'om_a', reason: (fields as any).content });
    await settle();
    expect([mocks.answer.mock.calls, replies.mock.calls, sourceMessages(), notices]).toEqual([[], [], [], []]);
    expect(outputDeliveryJournal(config.session.dataDir, APP).hasUnsettled(ds.session.sessionId)).toBe(false);
    forgetTurns();
    ds.session.substituteToldTurnIds = undefined;
    await crash(clis[0]!, 'om_a', { code: 1 }, 4);
    expect(told()).toEqual(['om_a']);
  });

  it.each([['provider_rate_limited', '额度'], ['provider_server_error', '模型'], ['provider_authentication_failed', '鉴权']])(
    'Claude 这一轮报错结束（%s）：把原因告诉机主一次，之后 CLI 退出也不再说', async (errorCode, reason) => {
      useSource('group');
      await working('group', 'om_a');
      clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'failed', errorCode });
      await until(() => reports.length === 1);
      await settle();
      clis[0]!.exit();
      await settle();
      expect(told()).toEqual(['om_a']);
      expect(reports[0]!.reason).toContain(reason);
      expect([...replies.mock.calls, ...sourceMessages()]).toEqual([]);
    });

  it('报错后在等自动续跑，又来了新提问：不再续跑的那条告诉机主', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, providerRecovery: { enabled: true } } as Partial<BotConfig>);
    await working('group', 'om_a');
    clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'failed', errorCode: 'provider_server_error', retryable: true });
    await settle();
    expect(reports).toEqual([]);
    await put('group', 'om_b');
    await until(() => reports.length === 1);
    expect(told()).toEqual(['om_a']);
    expect(taken()).toEqual(['om_a', 'om_b']);
  });

  it('过很久才自动续跑：在私聊里告诉机主要等，不发到源会话', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, providerRecovery: { enabled: true } } as Partial<BotConfig>);
    await working('group', 'om_a');
    clis[0]!.report('turn_terminal', {
      turnId: 'om_a', status: 'failed', errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 600_000,
    });
    await until(() => notices.length === 1);
    await settle();
    expect([replies.mock.calls, sourceMessages(), reports]).toEqual([[], [], []]);
  });

  it.each<[string, (cli: Cli, turnId: string) => void, string[]]>([
    ['答完了', (cli, turnId) => answer(cli, turnId), []],
    ['CLI 放弃了它', (cli, turnId) => cli.report('turns_abandoned', { turnIds: [turnId] }), ['om_a']],
    ['又遇到限额', (cli, turnId) => cli.report('turn_terminal', { turnId, status: 'failed', errorCode: 'provider_rate_limited' }), ['om_a']],
    ['CLI 退出', () => {}, ['om_a']],
  ])('自动续跑的那一轮%s：只按原来的提问告诉机主', async (_how, end, unanswered) => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, providerRecovery: { enabled: true } } as Partial<BotConfig>);
    await working('group', 'om_a');
    const cli = clis[0]!;
    cli.report('turn_terminal', { turnId: 'om_a', status: 'failed', errorCode: 'provider_server_error', retryable: true });
    cli.report('screen_update', { content: '', status: 'idle' });
    const before = cli.received.length;
    await until(() => cli.received.slice(before).some((message: any) => message.type === 'message'), 5_000);
    const turnId = cli.received.slice(before).find((message: any) => message.type === 'message').turnId;
    cli.confirm();
    await settle();
    end(cli, turnId);
    await settle();
    cli.exit();
    await settle();
    expect(told()).toEqual(unanswered);
  }, 15_000);

  it.each<[string, boolean, string[]]>([
    ['两条都告诉机主', false, ['om_a', 'om_b']],
    ['追问已经答过，只说另一条', true, ['om_a']],
  ])('追问并进上一轮、那一轮报错后自动续跑，续跑时 CLI 退出：%s', async (_what, answered, unanswered) => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, providerRecovery: { enabled: true } } as Partial<BotConfig>);
    await working('group', 'om_a');
    await put('group', 'om_b');
    const cli = clis[0]!;
    cli.confirm();
    if (answered) {
      answer(cli, 'om_b');
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
    }
    cli.report('turn_terminal', {
      turnId: 'om_a', status: 'failed', errorCode: 'provider_server_error', retryable: true, absorbedTurnIds: ['om_b'],
    });
    cli.report('turn_terminal', { turnId: 'om_b', status: 'failed', errorCode: 'provider_server_error', retryable: true, absorbedIntoHostTurnId: 'om_a' });
    cli.report('screen_update', { content: '', status: 'idle' });
    const before = cli.received.length;
    await until(() => cli.received.slice(before).some((message: any) => message.type === 'message'), 5_000);
    cli.confirm();
    await settle();
    expect(reports).toEqual([]);
    cli.exit();
    await settle();
    expect(told()).toEqual(unanswered);
  }, 15_000);

  it('源会话里没人看得到的提示改为私聊机主；说的是已经报过的提问就不再重复', async () => {
    useSource('group');
    await working('group', 'om_a');
    const notify = async (fields: object) => { clis[0]!.report('user_notify', fields); await settle(); };
    await notify({ kind: 'cli_startup_blocked', message: 'waiting for sign-in' });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('waiting for sign-in');
    await notify({ kind: 'queued_behind_other_sender', turnId: 'om_a', message: '' });
    expect(notices).toHaveLength(1);
    clis[0]!.report('turns_abandoned', { turnIds: ['om_a'] });
    await notify({ kind: 'restart_interruption', interruptedTurnId: 'om_a', message: 'the last turn was cut off' });
    expect(told()).toEqual(['om_a']);
    expect(notices).toHaveLength(1);
    await notify({ kind: 'restart_interruption', message: 'a background task was cut off' });
    expect(notices).toHaveLength(2);
    expect([...replies.mock.calls, ...sourceMessages()]).toEqual([]);
  });

  it.each([true, false])('追问并进上一轮一起答完：之后 CLI 退出时不说它没答（并入的消息先到：%s）', async absorbedFirst => {
    useSource('group');
    await working('group', 'om_a');
    await put('group', 'om_b');
    clis[0]!.confirm();
    const reply = async () => {
      answer(clis[0]!, 'om_a');
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
    };
    const end = () => clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'completed', absorbedTurnIds: ['om_b'] });
    if (absorbedFirst) { end(); await reply(); } else { await reply(); end(); }
    await settle();
    clis[0]!.report('turns_abandoned', { turnIds: ['om_a', 'om_b'] });
    clis[0]!.exit();
    await settle();
    expect(reports).toEqual([]);
  });

  it.each([true, false])('追问并进上一轮、那一轮失败：两条都告诉机主（并入的消息先到：%s）', async absorbedFirst => {
    useSource('group');
    await working('group', 'om_a');
    await put('group', 'om_b');
    clis[0]!.confirm();
    const fail = async () => { answer(clis[0]!, 'om_a', { turnFailed: true, content: 'quota exceeded' }); await settle(); };
    const end = async () => { clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'failed', absorbedTurnIds: ['om_b'] }); await settle(); };
    if (absorbedFirst) { await end(); await fail(); } else { await fail(); await end(); }
    expect(told()).toEqual(['om_a', 'om_b']);
  });

  it('终端后端丢失又没能恢复：没答完的交给机主，下一条用新进程', async () => {
    actualPool.__testOnly_resetBackendOutage({
      serverUp: async () => false, restart: (_ds, settled) => { queueMicrotask(() => settled('failed')); return true; },
    }, { gatherMs: 1, gatherJitterMs: 0, serverBackoffMs: [] });
    useSource('group');
    await working('group', 'om_a');
    clis[0]!.report('claude_exit', {
      code: null, signal: null, turnId: 'om_a', backendLost: { backend: 'hc', kind: 'gone', socketName: 'lost' },
    });
    await until(() => reports.length > 0);
    await put('group', 'om_b');
    expect(taken(clis.slice(1))).toEqual(['om_b']);
    expect(told()).toEqual(['om_a']);
    actualPool.__testOnly_resetBackendOutage();
  });

  it('CLI 拒收这条提问、又不能重发：告诉机主，CLI 继续接下一条', async () => {
    useSource('group');
    await put('group', 'om_a');
    await clis[0]!.running();
    clis[0]!.report('ready', { port: 4000, token: 'test' });
    clis[0]!.report('turn_input_rejected', { turnId: 'om_a', reason: 'execution_reconciliation_required' });
    await settle();
    expect(told()).toEqual(['om_a']);
    clis[0]!.confirm();
    await put('group', 'om_b');
    await settle();
    expect(taken()).toContain('om_b');
    expect(clis).toHaveLength(1);
  });

  describe('CLI 停下后、收尾期间又来提问', () => {
    /** The CLI had om_a; om_b waits in the session for whatever CLI runs next. */
    async function exitWhilePreparing(): Promise<() => void> {
      useSource('group');
      const ds = await working('group', 'om_a');
      ds.initialStartPending = true;
      await put('group', 'om_b');
      let prepared!: () => void;
      void runSessionTurn(ds.session.sessionId, () => new Promise<void>(resolve => { prepared = resolve; }));
      await settle();
      clis[0]!.exit();
      await settle();
      expect(reports).toEqual([]);
      return prepared;
    }

    it('它用新进程启动并带上还没交出去的，只有没答完的告诉机主', async () => {
      const prepared = await exitWhilePreparing();
      const next = put('group', 'om_c');
      await settle();
      prepared();
      await next;
      await settle();
      clis[1]!.confirm();
      await settle();
      expect(told()).toEqual(['om_a']);
      expect(taken(clis.slice(1))).toEqual(['om_b', 'om_c']);
    });

    it('它也没能启动：还没交出去的一并告诉机主，它自己由读取方再投', async () => {
      const prepared = await exitWhilePreparing();
      let fail!: () => void;
      vi.mocked(downloadResources).mockImplementationOnce(() => new Promise((_resolve, reject) => {
        fail = () => reject(new Error('download broke'));
      }));
      const next = put('group', 'om_c');
      await settle();
      prepared();
      await settle();
      fail();
      await expect(next).rejects.toThrow();
      await settle();
      expect(told()).toEqual(['om_a', 'om_b']);
      await put('group', 'om_c');
      expect(taken(clis.slice(1))).toEqual(['om_c']);
    });
  });

  describe('会话换了运行实例，旧进程把没写进去的提问留给后继', () => {
    async function retire(): Promise<DaemonSession> {
      useSource('group');
      const ds = await working('group', 'om_a');
      clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'completed' });
      await put('group', 'om_b');
      clis[0]!.confirm();
      await settle();
      saveUnsentInputs(unsentInputJournalFile(config.session.dataDir, ds.session.sessionId), [{ content: 'om_b', turnId: 'om_b' }]);
      return ds;
    }

    it('后继启动了：不打扰机主', async () => {
      await retire();
      clis[0]!.exit(WORKER_EXIT_RUNTIME_RETIRED);
      await until(() => clis.length === 2);
      await settle();
      expect(reports).toEqual([]);
      expect(mocks.reacting.has('om_b')).toBe(true);
    });

    it.each<[string, () => void]>([
      ['起不来', () => { failures.push(() => { throw new Error('worker start broke'); }); }],
      ['没就绪就退出', () => { void until(() => clis.length === 2).then(() => clis[1]!.exit()); }],
    ])('后继%s：告诉机主，不再重放', async (_how, fail) => {
      const ds = await retire();
      fail();
      clis[0]!.exit(WORKER_EXIT_RUNTIME_RETIRED);
      await until(() => reports.length > 0);
      expect(told()).toEqual(['om_b']);
      expect(hasUnsentInputs(unsentInputJournalFile(config.session.dataDir, ds.session.sessionId))).toBe(false);
    });

    it('后继收下以后 CLI 反复崩溃：告诉机主', async () => {
      await retire();
      clis[0]!.exit(WORKER_EXIT_RUNTIME_RETIRED);
      await until(() => clis.length === 2);
      await clis[1]!.running();
      clis[1]!.report('ready', { port: 4000, token: 'test' });
      await settle();
      await crash(clis[1]!, undefined, { code: 1 }, 4);
      await until(() => reports.length > 0);
      expect(told()).toEqual(['om_b']);
    });

    it('后继刚启动又被换掉：不再接着换，告诉机主，不再重放', async () => {
      const ds = await retire();
      const saved = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
      clis[0]!.exit(WORKER_EXIT_RUNTIME_RETIRED);
      await until(() => clis.length === 2);
      saveUnsentInputs(saved, [{ content: 'om_b', turnId: 'om_b' }]);
      clis[1]!.exit(WORKER_EXIT_RUNTIME_RETIRED);
      await until(() => reports.length > 0);
      await settle();
      expect([clis.length, told(), hasUnsentInputs(saved)]).toEqual([2, ['om_b'], false]);
    });
  });

  it.each([false, true])('上一个进程留给下一个的提问：启动失败时也告诉机主，之后不再重放；答过的不提（daemon 重启过：%s）', async restarted => {
    useSource('group');
    const ds = await working('group', 'om_answered');
    await put('group', 'om_saved');
    clis[0]!.confirm();
    answer(clis[0]!, 'om_answered');
    await until(() => mocks.answer.mock.calls.length === 1);
    await settle();
    actualPool.killWorker(ds);
    if (restarted) forgetTurns();
    const saved = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
    saveUnsentInputs(saved, ['om_answered', 'om_saved'].map(turnId => ({ content: turnId, turnId })));
    failures.push(() => { throw new Error('worker start broke'); });
    await expect(put('group', 'om_next')).rejects.toThrow();
    expect(told()).toEqual(['om_saved']);
    expect(hasUnsentInputs(saved)).toBe(false);

    await put('group', 'om_next');
    expect(taken(clis.slice(1))).toEqual(['om_next']);
  });

  it('Codex App 的历史会话被别处占用：这条交给机主，不往源会话发消息', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, cliId: 'codex-app' });
    await put('group', 'om_held');
    await clis[0]!.running();
    clis[0]!.report('ready', { port: 4000, token: 'test' });
    clis[0]!.report('claude_exit', { code: 1, signal: null, turnId: 'om_held', codexAppActiveWriter: true });
    await until(() => reports.length > 0);
    await settle();
    expect(told()).toEqual(['om_held']);
    // The owner has to release that session, so the reason must be this one.
    expect(reports[0]!.reason).toContain('Codex App');
    expect(sourceMessages()).toEqual([]);
  });

  it('worker 是主动停掉的：排着的提问留给下一次启动，不交给机主', async () => {
    useSource('group');
    const ds = await park('group', 'om_a', 'om_b');
    clis[0]!.report('ready', { port: 4000, token: 'test' });
    actualPool.killWorker(ds);
    await settle();
    await put('group', 'om_c');
    expect(taken(clis.slice(1))).toEqual(['om_b']);
    expect(told()).toEqual([]);
  });

  it('worker 是主动停掉的，接手没写进去的提问之后 CLI 又退出：一并告诉机主', async () => {
    useSource('group');
    const ds = await working('group', 'om_a');
    clis[0]!.report('turn_terminal', { turnId: 'om_a', status: 'completed' });
    await put('group', 'om_b');
    clis[0]!.confirm();
    await settle();
    actualPool.killWorker(ds);
    await settle();
    const saved = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
    saveUnsentInputs(saved, [{ content: 'om_b', turnId: 'om_b' }]);
    await working('group', 'om_c');
    // The new worker has written both into its CLI.
    discardUnsentInputs(saved);
    expect(reports).toEqual([]);
    clis[1]!.exit();
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_b', 'om_c']);
  });

  it('daemon 重启时主机内存不足：CLI 没确认过的提问交给机主，之后照常', async () => {
    useSource('group');
    await park('group', 'om_a', 'om_b');
    lowMemory();
    await restartDaemon();
    await until(() => reports.length === 1);
    expect(told()).toEqual(['om_b']);
    expectNothingHeld();

    mocks.worker = undefined;
    await put('group', 'om_c');
    expect(taken([clis[1]!])).toEqual(['om_c']);
  });

  it.each<[string, string, (cli: Cli) => Promise<void>]>([
    ['没就绪就退出', 'ENOENT', async cli => {
      cli.report('error', { message: 'spawn claude ENOENT' });
      await settle();
      cli.exit();
    }],
    ['接连启动失败', '127', async cli => {
      await cli.running();
      await crash(cli, 'om_b', { code: 127, startupFailure: true }, 2);
    }],
  ])('daemon 重启后 CLI %s：它没确认过的提问交给机主，下一条重新启动 CLI', async (_how, reason, fail) => {
    useSource('group');
    await park('group', 'om_a', 'om_b');
    await restartDaemon();
    await until(() => clis.length === 2);
    await fail(clis[1]!);
    await until(() => reports.length === 1);
    expect(told()).toEqual(['om_b']);
    expect(reports[0]!.reason).toContain(reason);
    // A worker that stayed is told to start its CLI again; otherwise there is a new one.
    await put('group', 'om_c');
    await settle();
    const restarted = clis[1]!.received.some(message => message.type === 'restart');
    expect(restarted || taken(clis.slice(2)).includes('om_c')).toBe(true);
    expect(told()).toEqual(['om_b']);
  });

  it('daemon 重启后 CLI 反复崩溃：它答到一半的提问告诉机主，下一条用新进程', async () => {
    useSource('group');
    await park('group', 'om_a', 'om_b');
    await restartDaemon();
    await until(() => clis.length === 2);
    await clis[1]!.running();
    clis[1]!.report('ready', { port: 4000, token: 'test' });
    clis[1]!.confirm();
    await settle();
    await crash(clis[1]!, 'om_b', { code: 1 }, 4);
    expect(told()).toEqual(['om_b']);
    await put('group', 'om_c');
    expect(taken(clis.slice(2))).toEqual(['om_c']);
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('daemon 重启时正在答、CLI 也没了：告诉机主，下一条照常（%s）', async source => {
    useSource(source);
    await working(source, 'om_a');
    terminals('missing');
    await restartDaemon();
    await put(source, 'om_b');
    for (let i = 0; i < 2; i += 1) await restartDaemon();
    expect(told()).toEqual(['om_a', 'om_b']);
    expect(taken()).toEqual(['om_a', 'om_b']);
  });

  it('daemon 重启时正在等自动续跑、CLI 也没了：还会续跑，不说它没答', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, providerRecovery: { enabled: true } } as Partial<BotConfig>);
    await working('group', 'om_a');
    clis[0]!.report('turn_terminal', {
      turnId: 'om_a', status: 'failed', errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 600_000,
    });
    await settle();
    terminals('missing');
    await restartDaemon();
    await settle();
    expect(reports).toEqual([]);
  });

  it('“已经告诉过机主”没能存下来：照样告诉机主，下一条照常', async () => {
    useSource('group');
    await working('group', 'om_a');
    mocks.failWrite = session => !!session.substituteToldTurnIds?.length;
    clis[0]!.exit();
    await settle();
    expect(mocks.failWrite).toBeUndefined();
    expect(told()).toEqual(['om_a']);
    await put('group', 'om_b');
    expect(taken()).toEqual(['om_a', 'om_b']);
  });

  it('unsent journal 删除失败：仍逐条告诉机主，残留文件不能把已放弃的提问带回去', async () => {
    useSource('group');
    const ds = await working('group', 'om_a');
    const journal = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
    saveUnsentInputs(journal, [{ content: '<<om_saved>>', turnId: 'om_saved' }]);
    // The first deletion target is a directory, so the real rmSync throws before
    // it can remove the valid main journal. This is deterministic even as root.
    mkdirSync(`${journal}.taken`, { recursive: true });
    clis[0]!.exit();
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_a', 'om_saved']);

    await put('group', 'om_b');
    expect(taken()).toEqual(['om_a', 'om_b']);
    expect(clis.at(-1)!.received[0].substituteToldTurnIds).toEqual(expect.arrayContaining(['om_a', 'om_saved']));
  });

  it('超过 64 条已放弃的残留输入也不会重放', async () => {
    useSource('group');
    const ds = await working('group', 'om_a');
    const journal = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
    saveUnsentInputs(journal, Array.from({ length: 65 }, (_, index) => ({
      content: `<<om_saved_${index}>>`, turnId: `om_saved_${index}`,
    })));
    mkdirSync(`${journal}.taken`, { recursive: true });
    clis[0]!.exit();
    await until(() => reports.length === 66);
    expect(ds.session.substituteToldTurnIds).toHaveLength(64);
    expect(ds.session.substituteToldTurnIds).not.toContain('om_saved_0');

    rmSync(`${journal}.taken`, { recursive: true, force: true });
    const abandoned: unknown[] = [];
    const scope = {
      sessionId: ds.session.sessionId, restoredUnsentInputs: new Set(), unsentInputJournalPath: () => journal,
      takeUnsentInputs, removeTakenUnsentInputs, settleTakenUnsentInputs,
      log: () => {}, send: () => {}, t: (x: string) => x,
      reportAbandonedTurns: (turnIds: unknown[]) => abandoned.push(...turnIds),
    };
    const restored = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({
      cliId: 'claude-code', sessionId: ds.session.sessionId, larkAppId: ds.larkAppId,
      substituteToldTurnIds: ds.session.substituteToldTurnIds,
    });
    expect(restored.map((input: any) => input.turnId)).toEqual([]);
  });

  it('恢复轮使用原始消息通知去重，journal 仍按恢复 turnId 阻止重放', async () => {
    useSource('group', { readOnlyTools: false });
    configure({ defaultWorkingDir: WORK, cliId: 'codex', guestToolPolicy: 'off' });
    const ds = await working('group', 'om_a');
    ds.session.replyTargets!['bmx-recovery-1'] = structuredClone(ds.session.replyTargets!.om_a);
    const journal = unsentInputJournalFile(config.session.dataDir, ds.session.sessionId);
    saveUnsentInputs(journal, [{ content: 'continue', turnId: 'bmx-recovery-1', failedTurnResendOf: 'om_a' }]);
    mkdirSync(`${journal}.taken`, { recursive: true });
    clis[0]!.exit();
    await until(() => reports.length === 1);
    expect(told()).toEqual(['om_a']);
    expect(ds.session.substituteToldTurnIds).not.toContain('bmx-recovery-1');

    rmSync(`${journal}.taken`, { recursive: true, force: true });
    const scope = {
      sessionId: ds.session.sessionId, restoredUnsentInputs: new Set(), unsentInputJournalPath: () => journal,
      takeUnsentInputs, removeTakenUnsentInputs, settleTakenUnsentInputs,
      log: () => {}, send: () => {}, t: (x: string) => x,
      reportAbandonedTurns: () => {},
    };
    const restored = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({
      cliId: 'codex', sessionId: ds.session.sessionId, larkAppId: ds.larkAppId,
      substituteToldTurnIds: ds.session.substituteToldTurnIds,
    });
    expect(restored.map((input: any) => input.turnId)).toEqual([]);
  });

  it('把提问交给 CLI 时通道刚好断开：没答完的都告诉机主，下一条照常', async () => {
    useSource('group');
    await working('group', 'om_a');
    const cli = clis[0]!;
    const send = cli.send;
    cli.send = ((message: any, ...rest: any[]) => {
      if (message.type === 'message') throw new Error('channel closed');
      return send(message, ...rest);
    }) as typeof send;
    await put('group', 'om_b');
    await until(() => reports.length === 2);
    await settle();
    expect(told()).toEqual(['om_a', 'om_b']);
    await put('group', 'om_c');
    await settle();
    expect(taken(clis.slice(1))).toEqual(['om_c']);
    expect(told()).toEqual(['om_a', 'om_b']);
  });

  it.each<[string, () => void]>([
    ['抛错', () => { failures.push(() => { throw new Error('worker start broke'); }); }],
    ['被拒绝', () => maintenance(true)],
  ])('等到内存之后启动失败（%s）：提问交给机主，下一条重新启动', async (_how, fail) => {
    useSource('group');
    lowMemory(1);
    const { checkWorkerAdmission } = await import('../src/core/worker-budget.js');
    lowMemory(Math.floor(checkWorkerAdmission(mocks.worker as any).pressure!.availableMemoryBytes! * 1.05));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await put('group', 'om_a');
    mocks.worker = undefined;
    fail();
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await until(() => reports.length === 1);
    expect(told()).toEqual(['om_a']);
    maintenance(false);
    await put('group', 'om_b');
    expect(taken()).toEqual(['om_b']);
  });

  it('先等内存、等不到才拒绝启动：等待期间收下的提问都交给机主', async () => {
    useSource('group');
    lowMemory(1);
    const { checkWorkerAdmission } = await import('../src/core/worker-budget.js');
    const available = checkWorkerAdmission(mocks.worker as any).pressure!.availableMemoryBytes!;
    lowMemory(Math.floor(available * 1.05));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await put('group', 'om_a');
    await put('group', 'om_b');
    expect([reports, clis]).toEqual([[], []]);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_a', 'om_b']);
    expectNothingHeld();

    mocks.worker = undefined;
    await put('group', 'om_c');
    expect(taken()).toEqual(['om_c']);
    expect(replies).not.toHaveBeenCalled();
  });

  it('凭证隔离切换期间先不启动，之后启动失败：期间收下的提问都交给机主，下一条重新启动', async () => {
    useSource('group');
    const held = acquireDeviceIsolationFreeze({ nonce: 'n', inventoryGeneration: 'g' });
    if (!held.ok) throw new Error('freeze refused');
    await put('group', 'om_a');
    await put('group', 'om_b');
    expect([reports, clis]).toEqual([[], []]);
    failures.push(() => { throw new Error('worker start broke'); }, () => { throw new Error('worker start broke'); });
    releaseDeviceIsolationFreeze(held.lease);
    await until(() => reports.length === 2);
    expect(told()).toEqual(['om_a', 'om_b']);
    expectNothingHeld();

    failures.length = 0;
    await put('group', 'om_c');
    expect(taken()).toEqual(['om_c']);
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('凭证隔离切换期间同一会话连来两条：第二条由读取方再投，各处理一次（%s）', async source => {
    useSource(source);
    actualPool.killWorker(await working(source, 'om_a'));
    const held = acquireDeviceIsolationFreeze({ nonce: 'n', inventoryGeneration: 'g' });
    if (!held.ok) throw new Error('freeze refused');
    await put(source, 'om_b');
    await expect(put(source, 'om_c')).rejects.toThrow();
    releaseDeviceIsolationFreeze(held.lease);
    await until(() => clis.length === 2);
    await put(source, 'om_c');
    await settle();
    expect(taken(clis.slice(1))).toEqual(['om_b', 'om_c']);
    expect(reports).toEqual([]);
  });

  it.each<Source>(['group', 'p2p', 'plugin'])('凭证隔离刚解冻、先来的还没启动时又来一条：由读取方再投，各处理一次（%s）', async source => {
    useSource(source);
    actualPool.killWorker(await working(source, 'om_a'));
    const held = acquireDeviceIsolationFreeze({ nonce: 'n', inventoryGeneration: 'g' });
    if (!held.ok) throw new Error('freeze refused');
    await put(source, 'om_b');
    vi.useFakeTimers({ toFake: ['setImmediate'] });
    releaseDeviceIsolationFreeze(held.lease);
    await expect(put(source, 'om_c')).rejects.toThrow();
    vi.runAllTimers();
    vi.useRealTimers();
    await until(() => clis.length === 2);
    await put(source, 'om_c');
    await settle();
    expect(taken(clis.slice(1))).toEqual(['om_b', 'om_c']);
    expect(clis).toHaveLength(2);
    expect(reports).toEqual([]);
  });

  it('凭证隔离切换期间，旧进程留下的提问还没启动又来两条：解冻后按顺序各处理一次', async () => {
    useSource('group');
    const ds = await park('group', 'om_a', 'om_b');
    clis[0]!.report('ready', { port: 4000, token: 'test' });
    actualPool.killWorker(ds);
    await settle();
    const held = acquireDeviceIsolationFreeze({ nonce: 'n', inventoryGeneration: 'g' });
    if (!held.ok) throw new Error('freeze refused');
    await put('group', 'om_c');
    await put('group', 'om_d');
    releaseDeviceIsolationFreeze(held.lease);
    await until(() => clis.length === 2);
    for (let i = 0; i < 3; i += 1) { clis[1]!.confirm(); await settle(); }
    expect(taken(clis.slice(1))).toEqual(['om_b', 'om_c', 'om_d']);
    expect(reports).toEqual([]);
  });

  describe('并发名额', () => {
    const limit = (totalPerBot: number, maxWaitMs = 600_000, cliId: BotConfig['cliId'] = 'claude-code') => configure({
      defaultWorkingDir: WORK, cliId, executionConcurrency: { enabled: true, totalPerBot, defaultPerInitiator: 1, maxWaitMs },
    } as Partial<BotConfig>);
    /** Another chat holds the only slot, so this question has to wait for one. */
    async function wait(messageId: string): Promise<void> {
      limit(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p');
      await put('p2p', `${messageId}_busy`);
      useSource('group');
      // Nobody has to be on the Bot's talk roster to ask the person it stands in for.
      await ask('group', messageId, { text: `<<${messageId}>>`, sender: 'ou_start_stranger' });
      expect(taken()).toEqual([`${messageId}_busy`]);
    }

    it('不在 Bot 授权名单里的人提问，排到后照常启动', async () => {
      await wait('om_slot');
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      expect(taken()).toEqual(['om_slot_busy', 'om_slot']);
      expect([...reports, ...replies.mock.calls, ...sourceMessages()]).toEqual([]);
    });

    it.each<[string, string, () => void]>([
      ['排到时目录已被删', 'om_slot_gone', () => { limit(2); rmSync(WORK, { recursive: true }); }],
      ['等待超时', 'om_slot_late', () => { limit(1, 1); }],
      ['排到时暂停了新启动', 'om_slot_paused', () => { limit(2); maintenance(true); }],
    ])('%s：提问交给机主，下一条重新启动', async (_how, id, change) => {
      await wait(id);
      change();
      await settle();
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 1);
      expect(told()).toEqual([id]);
      expectNothingHeld();

      mkdirSync(WORK, { recursive: true });
      maintenance(false);
      limit(2);
      await ask('group', `${id}_next`, { text: `<<${id}_next>>`, sender: 'ou_start_stranger' });
      expect(taken()).toEqual([`${id}_busy`, `${id}_next`]);
    });

    it.each<[string, Record<string, unknown>]>([
      ['关掉了分身', { enabled: false }],
      ['关掉了群聊', { enableGroup: false }],
      ['屏蔽了提问人', { ignoredSenderOpenIds: ['ou_start_stranger'] }],
      ['关闭了当前活跃时段', { activeHours: { enabled: true, start: '00:00', end: '00:01' } }],
    ])('排队期间机主%s：不再启动，告诉机主一次', async (_how, patch) => {
      await wait('om_slot_off');
      useSource('group', patch);
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 1);
      expect(told()).toEqual(['om_slot_off']);
      expect(reports[0]!.reason).toBe(t('personal_substitute.start_not_allowed', undefined, 'zh'));
      expect(taken()).toEqual(['om_slot_off_busy']);
    });

    it('排队期间从可写收紧到只读：不沿用旧权限启动', async () => {
      const cap = (totalPerBot: number, guestToolPolicy: BotConfig['guestToolPolicy']) => configure({
        defaultWorkingDir: WORK, guestToolPolicy,
        executionConcurrency: { enabled: true, totalPerBot, defaultPerInitiator: 1, maxWaitMs: 600_000 },
      } as Partial<BotConfig>);
      cap(1, 'off');
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p', { readOnlyTools: false });
      await put('p2p', 'om_policy_busy');
      useSource('group', { readOnlyTools: false });
      await ask('group', 'om_policy', { text: '<<om_policy>>', sender: 'ou_start_stranger' });
      const ds = sessions().find(candidate => candidate.session.replyTargets?.om_policy)!;
      expect(ds.session.personalSubstituteSessionLane).toBe('unrestricted');
      expect(ds.session.substituteReadOnly).toBeUndefined();
      expect(taken()).toEqual(['om_policy_busy']);

      cap(2, 'readonly');
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(taken()).toEqual(['om_policy_busy']);
      expect(told()).toEqual(['om_policy']);
    });

    it('排队期间替换 owner target：旧 @ 证据不再放行', async () => {
      const cap = (totalPerBot: number) => configure({
        defaultWorkingDir: WORK, guestToolPolicy: 'off',
        executionConcurrency: { enabled: true, totalPerBot, defaultPerInitiator: 1, maxWaitMs: 600_000 },
      } as Partial<BotConfig>);
      cap(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p', { readOnlyTools: false });
      await put('p2p', 'om_target_busy');
      useSource('group', { readOnlyTools: false });
      await ask('group', 'om_target', { text: '<<om_target>>', sender: 'ou_start_stranger' });
      expect(taken()).toEqual(['om_target_busy']);

      useSource('group', { readOnlyTools: false, targets: [{ openId: 'ou_replacement_owner', name: 'Replacement' }] });
      cap(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(taken()).toEqual(['om_target_busy']);
      expect(told()).toEqual(['om_target']);
    });

    it('排队期间关闭了外部提问：不再启动，告诉机主一次', async () => {
      limit(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p');
      await put('p2p', 'om_external_busy');
      useSource('plugin');
      await ask('plugin', 'om_external', { text: '<<om_external>>', sender: 'ou_external_guest' });
      expect(taken()).toEqual(['om_external_busy']);
      useSource('plugin', { allowExternal: false });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 1);
      expect(told()).toEqual(['om_external']);
      expect(taken()).toEqual(['om_external_busy']);
    });

    it('旧记录没有完整准入证据：恢复时不猜测放行，告诉机主', async () => {
      await wait('om_legacy');
      const ds = sessions().find(candidate => candidate.session.replyTargets?.om_legacy)!;
      delete ds.session.replyTargets!.om_legacy.substituteOwnerPolicy!.personalEvidence;
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 1);
      expect(told()).toEqual(['om_legacy']);
      expect(taken()).toEqual(['om_legacy_busy']);
    });
    it('排队期间屏蔽了会话里的另一个人：排着的这位照常启动', async () => {
      useSource('group');
      await ask('group', 'om_first', { text: '<<om_first>>', sender: 'ou_start_first' });
      clis[0]!.confirm();
      actualPool.killWorker(sessions()[0]!);
      await settle();
      limit(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p');
      await put('p2p', 'om_busy');
      useSource('group');
      await ask('group', 'om_second', { text: '<<om_second>>', sender: 'ou_start_stranger' });
      expect(taken()).toEqual(['om_first', 'om_busy']);
      useSource('group', { ignoredSenderOpenIds: ['ou_start_first'] });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(taken()).toEqual(['om_first', 'om_busy', 'om_second']);
      expect(reports).toEqual([]);
    });

    /** The session has answered before and its CLI is stopped; another chat holds the only slot. */
    async function waitInOldSession(messageId: string): Promise<DaemonSession> {
      useSource('group');
      const ds = await working('group', `${messageId}_before`);
      clis[0]!.report('turn_terminal', { turnId: `${messageId}_before`, status: 'completed' });
      await settle();
      actualPool.killWorker(ds);
      await settle();
      limit(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p');
      await put('p2p', `${messageId}_busy`);
      useSource('group');
      await put('group', messageId);
      expect(taken().at(-1)).toBe(`${messageId}_busy`);
      return ds;
    }

    it('后来的提问排不进去：只有它由读取方再投，先来的照常等名额、照常启动', async () => {
      await waitInOldSession('om_ahead');
      limit(0);
      await expect(put('group', 'om_refused')).rejects.toThrow();
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(taken().at(-1)).toBe('om_ahead');
      expect([...reports, ...replies.mock.calls, ...sourceMessages()]).toEqual([]);
    });

    it('排到的那条启动失败：同一会话里排在后面的也告诉机主，都不再自己启动', async () => {
      await waitInOldSession('om_front');
      await put('group', 'om_behind');
      failures.push(() => { throw new Error('worker start broke'); });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(told()).toEqual(['om_behind', 'om_front']);
      expect(taken().at(-1)).toBe('om_front_busy');
    });

    it('启动失败的收尾还没做完，又有一条开始等名额：等到后照常启动', async () => {
      const ds = await waitInOldSession('om_failed');
      let finish!: () => void;
      const preparing = runSessionTurn(ds.session.sessionId, () => new Promise<void>(resolve => { finish = resolve; }));
      failures.push(() => { throw new Error('worker start broke'); });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      limit(1);
      const later = put('group', 'om_later');
      await settle();
      finish();
      await Promise.all([preparing, later]);
      await settle();
      expect(taken().at(-1)).toBe('om_failed_busy');
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(taken().at(-1)).toBe('om_later');
      expect(told()).toEqual(['om_failed']);
    });

    it('启动失败时会话里还存着提问，收尾没做完又来一条等名额：排到后按顺序都处理，不告诉机主', async () => {
      useSource('group');
      const ds = await park('group', 'om_old', 'om_kept_first');
      clis[0]!.report('ready', { port: 4000, token: 'test' });
      actualPool.killWorker(ds);
      await settle();
      limit(1);
      actualPool.resumeExecutionCapacityQueue();
      useSource('p2p');
      await put('p2p', 'om_kept_busy');
      useSource('group');
      await put('group', 'om_kept');
      let finish!: () => void;
      const preparing = runSessionTurn(ds.session.sessionId, () => new Promise<void>(resolve => { finish = resolve; }));
      failures.push(() => { throw new Error('worker start broke'); });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      limit(1);
      const later = put('group', 'om_later');
      await settle();
      finish();
      await Promise.all([preparing, later]);
      await settle();
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      for (let i = 0; i < 3; i += 1) { await settle(); clis.at(-1)!.confirm(); }
      await settle();
      expect(taken(clis.slice(2))).toEqual(['om_kept_first', 'om_kept', 'om_later']);
      expect(told()).toEqual([]);
    });

    it('带原 trustedCaller 的空启动排队后照常接回', async () => {
      const ds = await waitInOldSession('om_blank_caller');
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await clis.at(-1)!.running();
      clis.at(-1)!.confirm();
      answer(clis.at(-1)!, 'om_blank_caller');
      clis.at(-1)!.report('turn_terminal', { turnId: 'om_blank_caller', status: 'completed' });
      clis.at(-1)!.report('screen_update', { content: '', status: 'idle' });
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
      actualPool.killWorker(ds);
      await settle();

      limit(1);
      const before = clis.length;
      const caller = { senderType: 'user', requestUserOpenId: PEER } as any;
      expect(actualPool.forkWorker(ds, '', { resume: true, trustedCaller: caller })).toBe(true);
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect(clis.length).toBe(before + 1);
      expect(clis.at(-1)!.received[0].prompt).toBe('');
      expect(reports).toEqual([]);
    });

    it('没带提问的启动等名额超时：不告诉机主', async () => {
      const ds = await waitInOldSession('om_asked');
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await clis.at(-1)!.running();
      clis.at(-1)!.confirm();
      answer(clis.at(-1)!, 'om_asked');
      clis.at(-1)!.report('turn_terminal', { turnId: 'om_asked', status: 'completed' });
      clis.at(-1)!.report('screen_update', { content: '', status: 'idle' });
      await until(() => mocks.answer.mock.calls.length === 1);
      await settle();
      actualPool.killWorker(ds);
      await settle();
      limit(1);
      expect(actualPool.forkWorker(ds, '', { resume: true })).toBe(true);
      const starts = taken().length;
      limit(1, 1);
      await settle();
      actualPool.drainExecutionCapacityQueue();
      await settle();
      expect([taken().length, ...reports]).toEqual([starts]);
    });

    it('启动失败的收尾还没做完就又轮到它：不再启动，只告诉机主', async () => {
      const ds = await waitInOldSession('om_late_start');
      let finish!: () => void;
      const preparing = runSessionTurn(ds.session.sessionId, () => new Promise<void>(resolve => { finish = resolve; }));
      failures.push(() => { throw new Error('worker start broke'); });
      limit(2);
      actualPool.drainExecutionCapacityQueue();
      await settle();
      actualPool.drainExecutionCapacityQueue();
      await settle();
      finish();
      await preparing;
      await until(() => reports.length === 1);
      expect(told()).toEqual(['om_late_start']);
      expect(taken()).not.toContain('om_late_start');
      await put('group', 'om_late_next');
      expect(taken().at(-1)).toBe('om_late_next');
    });

    it('排队时 daemon 重启过，之后等待超时：只说真正的提问', async () => {
      await wait('om_restarted');
      await restartDaemon();
      limit(1, 1);
      await settle();
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length > 0);
      await settle();
      expect(told()).toEqual(['om_restarted']);
    });

    it.each([[false, 0], [true, 0], [true, 1]])('轮到时写盘失败：告诉机主，下一条照常（CLI 还在：%s，第 %s 次写）', async (alive, nth) => {
      if (alive) {
        limit(1);
        actualPool.resumeExecutionCapacityQueue();
        useSource('group');
        await working('group', 'om_disk_before');
        clis[0]!.report('turn_terminal', { turnId: 'om_disk_before', status: 'completed' });
        clis[0]!.report('screen_update', { content: '', status: 'idle' });
        await settle();
        useSource('p2p');
        await ask('p2p', 'om_disk_busy', { text: '<<om_disk_busy>>', sender: 'ou_start_second' });
        useSource('group');
        await put('group', 'om_disk');
      } else await waitInOldSession('om_disk');
      expect(taken()).not.toContain('om_disk');
      limit(3);
      let left = nth;
      mocks.failWrite = () => left-- === 0;
      actualPool.drainExecutionCapacityQueue();
      await until(() => reports.length === 1);
      await settle();
      expect(told()).toEqual(['om_disk']);
      await put('group', 'om_disk_next');
      await settle();
      expect(taken().filter(turnId => turnId.startsWith('om_disk')).sort()).toEqual(['om_disk_before', 'om_disk_busy', 'om_disk_next']);
      expect(told()).toEqual(['om_disk']);
    });

    it.each<[string, number, object, string[]]>([
      ['平台代发', 0, {}, ['新会话', '新会话，凭证隔离切换中', 'CLI 在等提问', 'CLI 已停下']],
      ['插件代发', 0, viaPlugin, ['新会话', '新会话，凭证隔离切换中', 'CLI 在等提问', 'CLI 已停下']],
      ['开了并发限制', 50, {}, ['新会话', '新会话，凭证隔离切换中', 'CLI 已停下']],
    ])('处理提问时任何一次写盘失败：只处理一次或只告诉机主一次，下一条照常（%s）', async (_how, slots, route, stages) => {
      if (slots) { limit(slots); actualPool.resumeExecutionCapacityQueue(); }
      const { group } = CHAT;
      for (const stage of stages) {
        for (let write = 0, failed = true; failed; write += 1) {
          const id = `om_write_${stages.indexOf(stage)}_${write}`;
          CHAT.group = `${group}_${id}`;
          useSource('group', route);
          const say = (messageId: string) => ask('group', messageId, { text: `<<${messageId}>>`, sender: `ou_start_${id}` });
          if (!stage.startsWith('新会话')) {
            await say(`${id}_before`);
            const cli = clis.at(-1)!;
            await cli.running();
            cli.report('ready', { port: 4000, token: 'test' });
            cli.confirm();
            cli.report('turn_terminal', { turnId: `${id}_before`, status: 'completed' });
            await settle(10);
            if (stage === 'CLI 已停下') { actualPool.killWorker(sessions().at(-1)!); await settle(10); }
          }
          let left = write;
          mocks.failWrite = () => left-- === 0;
          const freeze = stage.includes('凭证隔离') ? acquireDeviceIsolationFreeze({ nonce: 'n', inventoryGeneration: 'g' }) : undefined;
          const delivered = await say(id).then(() => true, () => false);
          if (freeze?.ok) { releaseDeviceIsolationFreeze(freeze.lease); await settle(10); }
          if (!delivered) await say(id);
          await settle(10);
          failed = mocks.failWrite === undefined;
          mocks.failWrite = undefined;
          await say(`${id}_next`);
          for (let i = 0; i < 2; i += 1) { clis.at(-1)!.confirm(); await settle(10); }
          const own = (turnIds: string[]) => turnIds.filter(turnId => turnId.startsWith(id) && !turnId.endsWith('_before'));
          // Nobody delivers it again once it was taken in, so a start that fails later hands it to the owner.
          const handedOver = freeze && delivered ? own(told()) : [];
          expect([stage, write, ...handedOver, ...own(taken())]).toEqual([stage, write, id, `${id}_next`]);
          actualPool.killWorker(sessions().at(-1)!);
          await settle(10);
        }
      }
      Object.assign(CHAT, { group });
    }, 60_000);

    describe('占着名额的 CLI 没了', () => {
      async function busy(cliId?: BotConfig['cliId'], route = {}): Promise<void> {
        limit(1, undefined, cliId);
        actualPool.resumeExecutionCapacityQueue();
        useSource('group', route);
        await working('group', 'om_held');
      }
      const slot = (ds: DaemonSession) => sessionStore.readExecutionCapacityRecord(APP, ds.session.sessionId)!;
      /** Its worker and terminal are gone; what it had in hand is in doubt. */
      async function loseSlotHolder(): Promise<void> {
        const [ds] = sessions();
        const { token, workerGeneration, ownerEpoch } = slot(ds!);
        reconcileExecutionCapacityWorkerExit({
          botId: APP, sessionId: ds!.session.sessionId, generation: workerGeneration!, token: token!, ownerEpoch, backingAbsent: true,
        });
      }
      it.each<[string, () => Promise<void>, BotConfig['cliId']?]>([
        ['worker 退出', async () => { clis.at(-1)!.exit(); }],
        ['CLI 反复崩溃', async () => { await crash(clis.at(-1)!, 'om_held', { code: 1 }, 4); }],
        ['CLI 再也起不来', async () => { await crash(clis.at(-1)!, 'om_held', { code: 127, startupFailure: true }, 2); }],
        ['Codex App 的历史会话被别处占用', async () => {
          clis[0]!.report('claude_exit', { code: 1, signal: null, turnId: 'om_held', codexAppActiveWriter: true });
        }, 'codex-app'],
      ])('%s：没答完的告诉机主，名额让出来，下一条照常启动', async (_how, lose, cliId) => {
        await busy(cliId);
        await lose();
        await until(() => reports.length === 1);
        await settle();
        useSource('p2p');
        await ask('p2p', 'om_elsewhere', { text: '<<om_elsewhere>>', sender: 'ou_start_second' });
        expect(taken()).toEqual(['om_held', 'om_elsewhere']);
        limit(2);
        useSource('group');
        await put('group', 'om_after');
        expect(taken()).toEqual(['om_held', 'om_elsewhere', 'om_after']);
        expect(told()).toEqual(['om_held']);
      });

      it.each<Source>(['group', 'p2p', 'plugin'])('CLI 就绪前报错，退出前后又来提问：名额让出来，之后的照常启动（%s）', async source => {
        limit(1);
        actualPool.resumeExecutionCapacityQueue();
        useSource(source);
        await put(source, 'om_failed');
        clis[0]!.report('error', { message: 'ENOENT' });
        await put(source, 'om_meanwhile').catch(() => undefined);
        clis[0]!.exit();
        await until(() => reports.length === 2);
        await settle();
        const ds = sessions()[0]!;
        expect(slot(ds).token).toBeUndefined();
        for (const messageId of ['om_after', 'om_last']) await put(source, messageId);
        clis[1]!.confirm();
        await settle();
        expect(taken(clis.slice(1))).toEqual(['om_after', 'om_last']);
        expect(slot(ds).inFlight.map(input => input.turnId)).toEqual(['om_after', 'om_last']);
        expect(told()).toEqual(['om_failed', 'om_meanwhile']);
      });

      it('告诉过机主之后 daemon 重启：下一条提问照常，不把它再说一遍', async () => {
        await busy();
        clis[0]!.exit();
        await until(() => reports.length === 1);
        await settle();
        await restartDaemon();
        await put('group', 'om_after');
        expect(taken()).toEqual(['om_held', 'om_after']);
        expect(told()).toEqual(['om_held']);
      });

      it('daemon 重启后 CLI 还在答，worker 退出时没说是哪条：照样告诉机主', async () => {
        await busy();
        forgetTurns();
        clis[0]!.exit();
        await until(() => reports.length === 1);
        expect(told()).toEqual(['om_held']);
      });

      it.each<[string, () => Promise<void>]>([
        ['worker 退出', async () => { clis[0]!.exit(); }],
        ['CLI 反复崩溃', async () => { await crash(clis[0]!, 'om_held', { code: 1 }, 4); clis[0]!.exit(); }],
      ])('%s、终端没能结束：名额先不让出，等它真的没了再给别的会话', async (_how, lose) => {
        await busy();
        let terminal: 'exists' | 'missing' = 'exists';
        const spies = [
          vi.spyOn(TmuxBackend, 'killSession').mockReturnValue(undefined),
          vi.spyOn(TmuxBackend, 'probeSessionForTeardown').mockImplementation(() => terminal),
          vi.spyOn(TmuxBackend, 'probeSession').mockImplementation(() => terminal),
        ];
        await lose();
        await until(() => reports.length === 1);
        useSource('p2p');
        await ask('p2p', 'om_elsewhere', { text: '<<om_elsewhere>>', sender: 'ou_start_second' });
        await settle();
        expect(taken()).toEqual(['om_held']);
        terminal = 'missing';
        actualPool.drainExecutionCapacityQueue();
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
        actualPool.drainExecutionCapacityQueue();
        vi.useRealTimers();
        await settle();
        expect(taken()).toEqual(['om_held', 'om_elsewhere']);
        expect(told()).toEqual(['om_held']);
        for (const spy of spies) spy.mockRestore();
      });

      const later = async (ms: number) => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
        actualPool.drainExecutionCapacityQueue();
        vi.useRealTimers();
        await settle();
      };

      it.each<Source>(['group', 'p2p', 'plugin'])('终端还没确认结束时又来提问：由读取方再投，不会收下之后没有下文（%s）', async source => {
        limit(1);
        actualPool.resumeExecutionCapacityQueue();
        useSource(source);
        await working(source, 'om_held');
        await put(source, 'om_behind');
        const terminal = terminals('exists');
        clis[0]!.exit();
        await until(() => reports.length === 2);
        await settle();
        const early = await put(source, 'om_next').then(() => 'taken', () => 'refused');
        terminal.state = 'missing';
        await later(60_000); await later(120_000);
        if (early === 'refused') await put(source, 'om_next');
        await settle();
        expect(taken(clis.slice(1))).toEqual(['om_next']);
        expect(told()).toEqual(['om_behind', 'om_held']);
      });

      /** `om_held` got the slot and its CLI is still starting; `om_waiting` comes after it. */
      async function busyBeforeReady(): Promise<void> {
        await waitInOldSession('om_held');
        await put('group', 'om_waiting');
        limit(2);
        actualPool.drainExecutionCapacityQueue();
        await settle();
        expect(taken().at(-1)).toBe('om_held');
      }

      it('CLI 就绪前没了、终端还没确认结束：它的和排在后面的都告诉机主，之后不会又答出来', async () => {
        await busyBeforeReady();
        const terminal = terminals('exists');
        clis.at(-1)!.exit();
        await until(() => reports.length === 2);
        terminal.state = 'missing';
        await later(60_000); await later(120_000);
        await put('group', 'om_next');
        await settle();
        expect(taken().slice(taken().indexOf('om_held'))).toEqual(['om_held', 'om_next']);
        expect(told()).toEqual(['om_held', 'om_waiting']);
      });

      it('CLI 没确认收下就没了、终端还没确认结束：告诉机主之后不会又交给新的 CLI', async () => {
        await busy();
        const [cli] = clis;
        cli!.report('turn_terminal', { turnId: 'om_held', status: 'completed' });
        cli!.report('screen_update', { content: '', status: 'idle' });
        await settle();
        answer(cli!, 'om_held');
        await until(() => mocks.answer.mock.calls.length === 1);
        await put('group', 'om_unconfirmed');
        const terminal = terminals('exists');
        cli!.exit();
        await until(() => reports.length === 1);
        terminal.state = 'missing';
        for (let i = 1; i < 4; i += 1) await later(60_000 * i);
        expect(taken()).toEqual(['om_held', 'om_unconfirmed']);
        expect(told()).toEqual(['om_unconfirmed']);
        await put('group', 'om_next');
        expect(taken()).toEqual(['om_held', 'om_unconfirmed', 'om_next']);
      });

      it('daemon 重启后还没接回 CLI 时又来提问：先不动排着的，确定接不回来才告诉机主', async () => {
        await busyBeforeReady();
        const terminal = terminals('exists');
        vi.mocked(TmuxBackend.killSession).mockImplementation(() => { terminal.state = 'missing'; });
        lowMemory();
        await restartDaemon();
        actualPool.resumeExecutionCapacityQueue();
        await settle(300);
        mocks.worker = undefined;
        await expect(put('group', 'om_next')).rejects.toThrow();
        expect(told()).toEqual([]);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
        await put('group', 'om_next');
        vi.useRealTimers();
        await settle();
        expect(taken().slice(taken().indexOf('om_held'))).toEqual(['om_held', 'om_next']);
        expect(told()).toEqual(['om_held', 'om_waiting']);
      });

      it('daemon 重启时终端状态未知、之后确认没了：下一条照常启动', async () => {
        await busy();
        const terminal = terminals('unknown');
        await restartDaemon();
        actualPool.resumeExecutionCapacityQueue();
        await settle();
        terminal.state = 'missing';
        await later(60_000); await later(120_000);
        const r = await put('group', 'om_after').then(() => 'taken', e => String(e));
        await settle();
        expect(told()).toEqual(['om_held']);
        expect(taken()).toEqual(['om_held', 'om_after']);
      });

      it.each(['claude-code', 'codex-app'] as const)('daemon 重启后终端还在、但没能接回：不会一直拒收（%s）', async cliId => {
        await busy(cliId);
        const terminal = terminals('exists');
        let killed: 'exists' | 'missing' = 'missing';
        vi.mocked(TmuxBackend.killSession).mockImplementation(() => { terminal.state = killed; });
        lowMemory();
        await restartDaemon();
        actualPool.resumeExecutionCapacityQueue();
        await settle(300);
        mocks.worker = undefined;
        const r = [];
        r.push(await put('group', 'om_after').then(() => 'taken', e => String(e)));
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
        r.push(await put('group', 'om_after').then(() => 'taken', e => String(e)));
        vi.useRealTimers();
        await settle();
        expect(told()).toEqual(['om_held']);
        expect(taken()).toEqual(['om_held', 'om_after']);

        // Losing the next CLI as well starts a wait of its own.
        await clis.at(-1)!.running();
        clis.at(-1)!.confirm();
        await settle();
        terminal.state = 'exists';
        killed = 'exists';
        clis.at(-1)!.exit();
        await settle();
        killed = 'missing';
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 200_000 });
        await expect(put('group', 'om_last')).rejects.toThrow();
        vi.useRealTimers();
      });

      it('CLI 崩了一次又自动重启、不再接着答：名额让出来，别的会话照常', async () => {
        await busy();
        await crash(clis[0]!, 'om_held', { code: 1 }, 1);
        await clis[0]!.running();
        clis[0]!.report('turns_abandoned', { turnIds: ['om_held'] });
        clis[0]!.report('screen_update', { content: '', status: 'idle' });
        await settle();
        expect(told()).toEqual(['om_held']);
        useSource('p2p');
        await ask('p2p', 'om_elsewhere', { text: '<<om_elsewhere>>', sender: 'ou_start_second' });
        await settle();
        expect(taken()).toEqual(['om_held', 'om_elsewhere']);
      });

      it('回答正在由插件发出时 worker 退出：不说它没答', async () => {
        await busy(undefined, viaPlugin);
        let sent!: () => void;
        mocks.answer.mockImplementationOnce(() => new Promise(resolve => { sent = () => resolve({ messageId: 'om_answer' }); }));
        answer(clis[0]!, 'om_held');
        await until(() => mocks.answer.mock.calls.length === 1);
        clis[0]!.exit();
        await settle();
        sent();
        await settle();
        expect(reports).toEqual([]);
      });

      it.each<[string, string[]]>([
        ['告诉机主，新提问照常启动', []],
        ['它又投来也不再跑一遍，照样告诉机主', ['om_held']],
      ])('daemon 重启后 CLI 已经不在，重启前没答完的可能已经处理过：%s', async (_what, again) => {
        await busy();
        await loseSlotHolder();
        await restartDaemon();
        dedup = new PersonalSubstituteMessageDedupLedger();
        for (const messageId of again) await put('group', messageId).catch(() => undefined);
        await put('group', 'om_after');
        expect(told()).toEqual(['om_held']);
        expect(taken()).toEqual(['om_held', 'om_after']);
      });

      it('daemon 重启后 CLI 已经不在，还没交给它的那条又投来：照常启动，不告诉机主', async () => {
        await busy();
        await put('group', 'om_queued');
        expect(taken()).toEqual(['om_held', 'om_queued']);
        await loseSlotHolder();
        expect(slot(sessions()[0]!).inFlight.map(input => [input.turnId, input.state])).toEqual([
          ['om_held', 'attempted'], ['om_queued', 'prepared'],
        ]);
        await restartDaemon();
        dedup = new PersonalSubstituteMessageDedupLedger();
        await put('group', 'om_queued');
        expect(told()).toEqual(['om_held']);
        expect(taken().slice(2)).toEqual(['om_queued']);
      });

      it('排到名额后启动抛错：告诉机主，之后不会又自己启动', async () => {
        await wait('om_slot_throw');
        failures.push(() => { throw new Error('worker start broke'); });
        limit(2);
        actualPool.drainExecutionCapacityQueue();
        await until(() => reports.length === 1);
        await settle();
        actualPool.drainExecutionCapacityQueue();
        await settle();
        expect(told()).toEqual(['om_slot_throw']);
        expect(taken()).toEqual(['om_slot_throw_busy']);
      });

      it('拿到名额后启动抛错：由读取方再投，不留在排队里', async () => {
        limit(1);
        actualPool.resumeExecutionCapacityQueue();
        useSource('group');
        failures.push(() => { throw new Error('worker start broke'); });
        await expect(put('group', 'om_thrown')).rejects.toThrow();
        await settle();
        expectNothingHeld();
        await put('group', 'om_thrown');
        expect(taken()).toEqual(['om_thrown']);
        expect(reports).toEqual([]);
      });
    });

    it('Bot 在群里的分身没有名额可用：群里只发一条提示，机主不另外收到，有名额后照常', async () => {
      replies.mockResolvedValue('om_notice' as never);
      mocks.replyMessage.mockResolvedValue('om_notice');
      limit(0);
      useSource('group', { transport: 'plugin' });
      await askBotGroup('om_full');
      await settle();
      expect([...replies.mock.calls, ...sourceMessages()]).toHaveLength(1);
      expect([taken(), reports]).toEqual([[], []]);
      limit(1);
      await askBotGroup('om_free', '<<om_free>>');
      await settle();
      expect(taken()).toEqual(['om_free']);
    });
  });

  it('自动建 worktree 后启动失败、清理又写盘失败：提问仍交给机主，下一条重新开始', async () => {
    useSource('group');
    configure({ defaultWorkingDir: WORK, defaultWorkingDirAutoWorktree: true } as Partial<BotConfig>);
    failures.push(() => {
      mocks.failWrite = session => session.queued === false && session.status === 'active';
      throw new Error('worker start broke');
    });
    await put('group', 'om_a');
    await put('group', 'om_b');
    await until(() => reports.length === 2);
    expect(mocks.failWrite).toBeUndefined();
    expect(told()).toEqual(['om_a', 'om_b']);

    await put('group', 'om_c');
    await until(() => taken().length === 1);
    expect(taken()).toEqual(['om_c']);
  });

  it('Bot 在群里的分身：启动失败的提示照旧发在群里，不另外打扰机主', async () => {
    useSource('group', { transport: 'plugin' });
    replies.mockResolvedValue('om_notice' as never);
    await askBotGroup('om_a');
    clis[0]!.report('error', { message: 'spawn claude ENOENT', turnId: 'om_a' });
    clis[0]!.exit();
    await until(() => replies.mock.calls.length > 0);
    expect(reports).toEqual([]);
  });
});

describe('Bot 就在群里的分身', () => {
  beforeEach(() => {
    useSource('group', { transport: 'plugin' });
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
  });

  it('目录不存在时仍在群里发选目录卡，不另外打扰机主', async () => {
    configure({ defaultWorkingDir: GONE });
    await askBotGroup('om_a');
    expect(sourceMessages().map(call => call[3])).toEqual(['interactive']);
    expect(sessions().map(ds => ds.pendingRepo)).toEqual([true]);
    expect(reports).toEqual([]);
  });

  it('会话运行过、目录后来被删：仍在群里发恢复提示，不另外打扰机主', async () => {
    await askBotGroup('om_a');
    loseWorker(started[0]!.ds);
    rmSync(WORK, { recursive: true });
    await expect(askBotGroup('om_b')).rejects.toThrow();
    expect(mocks.onMissingWorkingDir).toHaveBeenCalledTimes(1);
    expect(reports).toEqual([]);
  });

  it('开场启动失败：群里照旧提示重发，下一条提问照常启动', async () => {
    throwOnce();
    await expect(askBotGroup('om_a')).rejects.toThrow('worker start broke');
    expect(sourceMessages()).toHaveLength(1);

    await askBotGroup('om_b');
    expect(started.map(start => start.turnId)).toEqual(['om_b']);
    expect(started[0]!.text).not.toContain('om_a');
    expect(reports).toEqual([]);
  });

  it('开场已经保存后启动失败：下一条提问把两条一起启动', async () => {
    configure({ workingDir: WORK });
    throwOnce();
    await expect(askBotGroup('om_a')).rejects.toThrow('worker start broke');
    await askBotGroup('om_b');
    expect(started).toHaveLength(1);
    expect(started[0]!.text).toMatch(/ask om_a[^]*ask om_b/);
    expect(rows()).toHaveLength(1);
  });

  it.each<[string, Partial<BotConfig>, string[]]>([
    ['默认目录', { defaultWorkingDir: WORK }, ['ask om_b', 'ask om_c']],
    ['只有 workingDir，开场已经保存', { workingDir: WORK }, ['ask om_a', 'ask om_b', 'ask om_c']],
  ])('排在失败开场后面的提问随下一次启动处理，顺序不变（%s）', async (_dir, bot, order) => {
    configure(bot);
    mocks.forkWorker.mockImplementation(actualPool.forkWorker);
    let proceed!: () => void;
    mocks.getAvailableBots.mockImplementationOnce(() => new Promise(resolve => { proceed = () => resolve([]); }));
    throwOnce();
    const opening = askBotGroup('om_a');
    await until(() => !!proceed);
    await askBotGroup('om_b');
    proceed();
    await expect(opening).rejects.toThrow('worker start broke');

    await askBotGroup('om_c');
    const inputs = () => [started.map(start => start.text), ...sentMessages(started[0]?.ds).map(message => message.content)].flat();
    await until(() => inputs().length === order.length);
    expect(inputs().map(text => text.match(/ask om_\w/g)).flat()).toEqual(order);
    expect(reports).toEqual([]);
  });

  it('原生命令开场启动失败后，不会混进下一条提问', async () => {
    useSource('group', { transport: 'plugin', triggerPrefixes: [] });
    throwOnce();
    await expect(askBotGroup('om_a', '/goal ship it')).rejects.toThrow('worker start broke');
    await askBotGroup('om_b');
    expect(started.map(start => start.turnId)).toEqual(['om_b']);
    expect(started[0]!.ds.pendingRawInput).toBeUndefined();
  });
});
