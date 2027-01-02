/**
 * 单机（非 primary）长断线 / 重启后的入站补收。
 *
 * 真实组件：断点文件、按 app + message_id 的持久去重、原 `im.message.receive_v1` 入口、
 * 准入与按锚点串行的车道。只替换飞书网络层（列群、拉历史、查 union_id）和 WS 传输，
 * 传输的生命周期回调由测试按时序触发；时钟是假时钟。
 */
// 第一行：不在数据目录围栏内就拒绝运行（afterEach 会删 dedup 目录）。
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const net = vi.hoisted(() => ({
  transports: new Map<string, { dispatcher: any; lifecycle: any }>(),
  chats: new Map<string, Array<{ chatId: string; chatMode?: string }>>(),
  history: new Map<string, any[]>(),
  historyFailure: new Map<string, Error>(),
  /** 拉某群历史前先等这个门，模拟慢分页。 */
  historyGate: new Map<string, Promise<void>>(),
  messageDetails: new Map<string, any>(),
  detailCalls: [] as string[],
  historyCalls: [] as Array<{ app: string; chatId: string; startTimeMs?: number; endTimeMs?: number }>,
  /** 按群覆盖成员人数；默认 3 人 1 bot 的多人群。 */
  chatInfo: new Map<string, { userCount: number; botCount: number }>(),
  chatModes: new Map<string, 'group' | 'topic'>(),
  unionLookup: vi.fn(async (_app: string, _openId: string): Promise<any> => ({ status: 'unavailable' })),
  siblingLookup: vi.fn(async (_app: string, _chatId: string, openId: string): Promise<any> => ({ ok: false, reason: `not_sibling:${openId}` })),
  messageUnion: vi.fn(async (_app: string, _messageId: string): Promise<string | null> => null),
  outbound: vi.fn(async (..._args: any[]) => 'om_outbound'),
}));

vi.mock('../src/im/lark/transport/connection.js', () => ({
  startLarkConnection: vi.fn((appId: string, _secret: string, dispatcher: any, _brand: unknown, lifecycle: any) => {
    net.transports.set(appId, { dispatcher, lifecycle });
    return { close: vi.fn(), isConnected: () => true, switchDomain: () => false };
  }),
}));

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    listChatMessagesUntil: async (app: string, chatId: string, options: any = {}) => {
      net.historyCalls.push({ app, chatId, startTimeMs: options.startTimeMs, endTimeMs: options.endTimeMs });
      const gate = net.historyGate.get(chatId);
      if (gate) await gate;
      const failure = net.historyFailure.get(chatId);
      if (failure) throw failure;
      const chronological = [...(net.history.get(chatId) ?? [])];
      if (!options.stopAfter) return chronological;
      // 与真实 helper 一致：最新向最旧扫描，stopAfter 命中的那条也包含在结果里。
      const scanned: any[] = [];
      for (const message of chronological.reverse()) {
        scanned.push(message);
        if (options.stopAfter(message, scanned.length)) return scanned.reverse();
      }
      return scanned.reverse();
    },
    getMessageDetail: async (_app: string, messageId: string, options?: any) => {
      net.detailCalls.push(messageId);
      const detail = net.messageDetails.get(messageId);
      if (typeof detail === 'function') return detail(options);
      if (detail) return { items: [detail] };
      throw new Error(`unexpected message detail lookup ${messageId}`);
    },
    resolveUnionIdFromOpenIdStrict: (app: string, openId: string) => net.unionLookup(app, openId),
    resolveSiblingBotBySenderOpenId: (app: string, chatId: string, openId: string) => net.siblingLookup(app, chatId, openId),
    resolveUnionIdFromOpenId: async () => null,
    resolveMessageSenderUnionId: (app: string, messageId: string) => net.messageUnion(app, messageId),
    getChatMode: async (_app: string, chatId: string) => net.chatModes.get(chatId) ?? 'group',
    getChatModeStrict: async (_app: string, chatId: string) => net.chatModes.get(chatId) ?? 'group',
    getCachedChatMode: (_app: string, chatId: string) => net.chatModes.get(chatId) ?? 'group',
    getCachedChatModeStrict: (_app: string, chatId: string) => net.chatModes.get(chatId) ?? 'group',
    getChatInfo: async (_app: string, chatId: string) => net.chatInfo.get(chatId) ?? { userCount: 3, botCount: 1 },
    listCurrentChatBotMembers: async () => [],
    getChatRoutingFacts: async () => ({ external: false, mode: 'group' }),
    isHumanOpenId: async () => true,
    getUserProfile: async () => null,
    getChatName: async () => null,
    listChatMemberOpenIds: async () => [],
    replyMessage: (...args: any[]) => net.outbound('reply', ...args),
    sendMessage: (...args: any[]) => net.outbound('send', ...args),
    sendUserMessage: (...args: any[]) => net.outbound('dm', ...args),
  };
});

vi.mock('../src/services/groups-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/groups-store.js')>()),
  listChats: async (app: string) => net.chats.get(app) ?? [],
}));

import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  createLarkEventDispatcherRuntime,
  markForwardFollowupsSessionsReady,
  recoverIngressGapOnce,
  __resetEventClaimsForTest,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import { classifyIngressGapMessages, readIngressGapCheckpoint, writeIngressGapCheckpoint, planIngressGapWindow, INGRESS_GAP_MAX_WINDOW_MS, INGRESS_GAP_NARROW_WINDOW_MS, INGRESS_GAP_THRESHOLD_MS, IngressGapRecoveryTimeoutError, ingressGapApplicationContext, isIngressGapWindowOverflowError, narrowIngressGapWindowOnFailure, primaryIngressRecoveryWatchdogStage } from '../src/im/lark/ingress-gap-recovery.js';
import { getLarkConnectionHealth, registerLarkConnectionHealth } from '../src/im/lark/transport/connection-health.js';
import { isLarkFrequencyLimited } from '../src/im/lark/primary-recovery-pacer.js';
import { deliverHostedLarkEnvelope, updateHostedLarkTunnelState } from '../src/im/lark/transport/hosted-connection.js';
import { parseHostedLarkEnvelope } from '../src/im/lark/hosted/hosted-delivery.js';
import { hostedTestEnvelope, hostedTestEvent, marshalHostedTestEnvelope } from './helpers/hosted-lark-delivery.js';
import { applyPlatformTeamSync } from '../src/services/platform-team-store.js';
import { REPLY_CARD_FOOTER_MARKER } from '../src/im/lark/md-card.js';
import { matchMessageTriggerSenderTasks, matchMessageTriggerTasks } from '../src/core/schedule-message-trigger.js';
import type { HostedTunnelStateSnapshot } from '../src/im/lark/hosted/tunnel-state.js';
import { _resetCacheForTest as resetSeen, claimMessageOnce, hasClaimedMessage, markListenerPreflightPending } from '../src/services/seen-message-store.js';
import { _resetCacheForTest as resetTriggered } from '../src/services/triggered-message-store.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';
import { mergeGlobalConfig } from '../src/global-config.js';
import { nativeSubstituteIngressGapHandlers } from '../src/core/personal-substitute-native-ownership.js';
import { nativeP2pAdmissionWrite } from '../src/core/personal-substitute-native-p2p-admission.js';
import { init as initSessionStore, recordNativeP2pSettlement, updateSession } from '../src/services/session-store.js';

const HOUR = 60 * 60_000;
const MIN = 60_000;
const T0 = Date.parse('2026-12-10T06:00:00.000Z');
const USER = 'ou_gap_user';
const UNION_ONLY_USER = 'ou_gap_union_user';
const UNION = 'on_gap_union';
const STRANGER = 'ou_gap_stranger';

let appSeq = 0;
const cleanups: Array<() => void> = [];

interface Bot {
  appId: string;
  openId: string;
  link: { lastInboundAt: number | null };
  hostedPlatformUrl?: string;
  turns: Array<{ kind: 'new' | 'reply'; data: any; ctx: any }>;
  handlers: EventHandlers;
}

function newBot(options: {
  allowedUsers?: string[];
  hostedPlatformUrl?: string;
  config?: Record<string, unknown>;
  handle?: (data: any) => Promise<void>;
  extraHandlers?: Partial<EventHandlers>;
} = {}): Bot {
  appSeq += 1;
  const appId = `cli_gap${appSeq}x${Math.random().toString(36).slice(2, 8)}`;
  const openId = `ou_gap_bot_${appSeq}`;
  const bot = registerBot({
    larkAppId: appId,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: options.allowedUsers ?? [USER],
    ...(options.hostedPlatformUrl ? { larkTransport: {
      mode: 'hosted', platformUrl: options.hostedPlatformUrl,
      credentialRef: '/tmp/hosted-ingress-gap-test-credential.json',
    } } : {}),
  } as any);
  Object.assign(bot.config, options.config);
  bot.botOpenId = openId;
  const link = { lastInboundAt: null as number | null };
  cleanups.push(registerLarkConnectionHealth(appId, () => ({
    state: 'connected', since: T0, attempts: 1, lastInboundAt: link.lastInboundAt,
  })));
  const turns: Bot['turns'] = [];
  const record = (kind: 'new' | 'reply') => async (data: any, ctx: any) => {
    turns.push({ kind, data, ctx });
    await options.handle?.(data);
  };
  markForwardFollowupsSessionsReady(appId);
  return {
    appId,
    openId,
    link,
    ...(options.hostedPlatformUrl ? { hostedPlatformUrl: options.hostedPlatformUrl } : {}),
    turns,
    handlers: {
      handleCardAction: vi.fn(async () => ({})),
      handleNewTopic: vi.fn(record('new')),
      handleThreadReply: vi.fn(record('reply')),
      isSessionOwner: () => false,
      ...options.extraHandlers,
    },
  };
}

function start(bot: Bot, options: Record<string, unknown> = {}) {
  const runtime = createLarkEventDispatcherRuntime(bot.appId, 'secret', bot.handlers, 'feishu', undefined, options as any);
  runtime.connect();
  cleanups.push(() => runtime.close());
  return runtime;
}

const lifecycle = (bot: Bot) => net.transports.get(bot.appId)!.lifecycle;
const receive = (bot: Bot, data: any) => net.transports.get(bot.appId)!.dispatcher.handles.get('im.message.receive_v1')(data);

/** 一行 REST 历史消息（列表接口的形状）。 */
function row(input: {
  id: string; chatId: string; at: number; text?: string; sender?: string; mentions?: string[];
  bot?: string; botOpenId?: string; parentId?: string; deleted?: boolean; msgType?: string;
  /** 话题内回复：同时带话题根和话题 ID。 */
  topic?: { rootId: string; threadId: string };
}) {
  const mentions = (input.mentions ?? []).map((openId, index) => ({
    key: `@_user_${index + 1}`, id: openId, id_type: 'open_id', name: `bot${index + 1}`,
  }));
  // 正文自己写了 @ 的位置时不再加在开头。
  const prefix = input.text?.includes('@_user_') ? '' : mentions.map(mention => `${mention.key} `).join('');
  return {
    message_id: input.id,
    chat_id: input.chatId,
    chat_type: 'group',
    msg_type: input.msgType ?? 'text',
    create_time: String(input.at),
    body: { content: JSON.stringify({ text: `${prefix}${input.text ?? '问题'}` }) },
    mentions,
    ...(input.parentId ? { parent_id: input.parentId, root_id: input.parentId } : {}),
    ...(input.topic ? { parent_id: input.topic.rootId, root_id: input.topic.rootId, thread_id: input.topic.threadId } : {}),
    ...(input.deleted ? { deleted: true } : {}),
    sender: input.bot
      ? { id: input.bot, ...(input.botOpenId ? { open_bot_id: input.botOpenId } : {}), id_type: 'app_id', sender_type: 'app' }
      : { id: input.sender ?? USER, id_type: 'open_id', sender_type: 'user' },
  };
}

/** 同一条消息的实时 WS 事件形状。 */
function wsEvent(input: {
  id: string; chatId: string; at: number; mentions: string[]; sender?: string; text?: string;
  topic?: { rootId: string; threadId: string };
}) {
  const mentions = input.mentions.map((openId, index) => ({ key: `@_user_${index + 1}`, id: { open_id: openId }, name: `bot${index + 1}` }));
  return {
    sender: { sender_id: { open_id: input.sender ?? USER }, sender_type: 'user' },
    message: {
      message_id: input.id,
      chat_id: input.chatId,
      chat_type: 'group',
      message_type: 'text',
      create_time: String(input.at),
      content: JSON.stringify({ text: `${mentions.map(mention => `${mention.key} `).join('')}${input.text ?? '问题'}` }),
      mentions,
      ...(input.topic ? { parent_id: input.topic.rootId, root_id: input.topic.rootId, thread_id: input.topic.threadId } : {}),
    },
  };
}

/** 推进假时钟并让 setImmediate 排队的原入口工作跑完。 */
async function drain(rounds = 40): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await vi.advanceTimersByTimeAsync(5);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

// 源码结构护栏(K2)：tryDispatchSuperAgentInbound 埋在 daemon 闭包中，当前没有可导入
// seam；这里只切出并执行真实函数，断言其路由行为，不读取源码文本作断言。
function daemonFunction(name: string, scope: Record<string, unknown>) {
  const source = ts.createSourceFile('daemon.ts', readFileSync(join(process.cwd(), 'src/daemon.ts'), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement)
    && statement.name?.text === name);
  if (!declaration) throw new Error(`Missing daemon function ${name}`);
  const code = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function('scope', `with (scope) { ${code}; return ${name}; }`)(scope);
}

const turnIds = (bot: Bot) => bot.turns.map(turn => turn.data.message.message_id);
const checkpointFile = (bot: Bot) => join(config.session.dataDir, 'dedup', `ingress-gap-${bot.appId}.json`);
const checkpoint = (bot: Bot) => {
  const read = readIngressGapCheckpoint(bot.appId);
  if (read.kind !== 'ok') throw new Error(`checkpoint ${read.kind}`);
  return read.checkpoint;
};

/** 断开前最后一帧在 `lastFrame`，断开发生在 `at`。 */
function disconnect(bot: Bot, lastFrame: number, at = lastFrame + 30_000): void {
  bot.link.lastInboundAt = lastFrame;
  vi.setSystemTime(at);
  lifecycle(bot).onReconnecting();
}

async function reconnect(bot: Bot, at: number): Promise<void> {
  vi.setSystemTime(at);
  bot.link.lastInboundAt = at;
  lifecycle(bot).onReconnected();
  await drain();
}

function hostedTunnel(bot: Bot, input: Partial<HostedTunnelStateSnapshot>) {
  if (!bot.hostedPlatformUrl) throw new Error('not a hosted test bot');
  return updateHostedLarkTunnelState(bot.appId, {
    v: 1,
    platformUrl: bot.hostedPlatformUrl,
    tunnelId: 'hosted-ingress-test',
    revision: 1,
    state: 'connected',
    dataState: 'connected',
    ...input,
  });
}

/** 模拟进程重启：内存缓存清空，盘上状态保留。 */
function restartProcess(): void {
  resetSeen();
  resetTriggered();
  __resetEventClaimsForTest();
  __resetAnchorQueues();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(T0);
  config.daemon.forwardFollowupWaitMs = 0;
  net.transports.clear();
  net.chats.clear();
  net.history.clear();
  net.historyFailure.clear();
  net.historyGate.clear();
  net.messageDetails.clear();
  net.detailCalls.length = 0;
  net.historyCalls.length = 0;
  net.chatInfo.clear();
  net.chatModes.clear();
  net.unionLookup.mockReset().mockResolvedValue({ status: 'unavailable' });
  net.siblingLookup.mockReset().mockImplementation(async (_app, _chatId, openId) => ({ ok: false, reason: `not_sibling:${openId}` }));
  net.messageUnion.mockReset().mockResolvedValue(null);
  net.outbound.mockClear();
  restartProcess();
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  __testOnly_resetBotRegistry();
  vi.useRealTimers();
  rmSync(join(config.session.dataDir, 'dedup'), { recursive: true, force: true });
});

describe('单机长断线补收', () => {
  it('托管控制隧道重连驱动原入口补扫，首次在线快照只补扫一遍', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_control_gap';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    start(bot);
    await drain();
    expect(net.historyCalls).toEqual([]);

    hostedTunnel(bot, { revision: 1 });
    await drain();
    expect(net.historyCalls).toHaveLength(1);
    vi.setSystemTime(T0 + 30_000);
    hostedTunnel(bot, { revision: 2, state: 'reconnecting' });

    const asked = T0 + 3 * HOUR;
    net.history.set(chatId, [row({ id: 'om_hosted_control_gap', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(asked + 10_000);
    hostedTunnel(bot, { revision: 3 });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_control_gap']);
    expect(bot.turns[0]!.ctx.ingressGapDelivery).toEqual({ createdAt: asked });
    expect(net.historyCalls.at(-1)).toMatchObject({ app: bot.appId, chatId });
  });

  it('托管首个快照离线时，首次 registered 仍补回启动窗口消息', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_startup_gap';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    start(bot);
    await drain();
    hostedTunnel(bot, { revision: 1, state: 'reconnecting' });

    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_startup_gap', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 5 * MIN + 10_000);
    hostedTunnel(bot, { revision: 2 });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_startup_gap']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('托管数据面持续断流按首次失败时刻补扫，不回溯到最后一条旧消息', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_data_gap';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    start(bot);
    await drain();
    hostedTunnel(bot, { revision: 1 });
    await drain();

    const outageSince = T0 + 30_000;
    vi.setSystemTime(outageSince);
    hostedTunnel(bot, {
      revision: 2,
      dataState: 'reconnecting',
      dataOutageSince: outageSince,
    });
    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_data_gap', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 6 * MIN);
    hostedTunnel(bot, { revision: 3, dataOutageSince: outageSince });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_data_gap']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(outageSince - 2 * MIN);
  });

  it('revision gap hiding an earlier control disconnect conservatively covers the hidden window', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_gap_control';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    start(bot);
    await drain();
    // drain() advances the fake clock a little; pin the baseline anchor to T0.
    vi.setSystemTime(T0);
    hostedTunnel(bot, { revision: 1 });
    await drain();
    // rev2 (control disconnect at T0+30s) and rev3 (reconnect) are lost. The
    // daemon first sees rev4: a later data outage at T0+10min with its own T.
    const dataSince = T0 + 10 * MIN;
    vi.setSystemTime(dataSince);
    hostedTunnel(bot, {
      revision: 4,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: dataSince,
    });
    // A real message arrived during the hidden control gap at T0+5min.
    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_gap_control', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 11 * MIN);
    hostedTunnel(bot, { revision: 5, dataOutageSince: dataSince });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_gap_control']);
    // Conservative boundary is the persistent real-frame time T0, not the later
    // data T (which would start the scan at T0+8min and skip the T0+5min message).
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('revision gap with a late live delivery still anchors before the hidden missed message', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_late_frame';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    start(bot);
    await drain();
    // drain() advances the fake clock a little; pin the baseline anchor to T0.
    vi.setSystemTime(T0);
    hostedTunnel(bot, { revision: 1 });
    await drain();

    // A missed @ message sits inside the hidden control gap at T0+5min.
    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_late_frame', chatId, at: asked, mentions: [bot.openId] })]);

    // A later real-time hosted delivery at T0+9min advances lastInboundAt past
    // the missed message. It must not become the reconstruction boundary.
    vi.setSystemTime(T0 + 9 * MIN);
    const eventBytes = hostedTestEvent('om_late_delivery');
    const envelope = hostedTestEnvelope(eventBytes, { appId: bot.appId });
    const parsed = parseHostedLarkEnvelope(marshalHostedTestEnvelope(envelope, eventBytes));
    await deliverHostedLarkEnvelope(bot.appId, parsed);
    await drain();
    expect(getLarkConnectionHealth(bot.appId)?.lastInboundAt).toBe(T0 + 9 * MIN);

    // Data outage T at T0+10min and recovery at T0+15min arrive across the gap.
    const dataSince = T0 + 10 * MIN;
    vi.setSystemTime(dataSince);
    hostedTunnel(bot, {
      revision: 4,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: dataSince,
    });
    vi.setSystemTime(T0 + 15 * MIN);
    hostedTunnel(bot, { revision: 5, dataOutageSince: dataSince });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_late_frame']);
    // Anchor is the rev1 connected state start T0, so the scan covers T0+5min
    // even though current lastInboundAt advanced to T0+9min.
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('contiguous control reconnect applied after a late delivery still anchors before the missed message', async () => {
    // Kimi P2 #5: revision-contiguous does not order the health IPC against the
    // delivery IPC. The reconnecting snapshot can be applied after a late frame
    // advanced lastInboundAt; the control-only boundary must use the anchor.
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_reorder_control';
    net.chats.set(bot.appId, [{ chatId }]);
    writeIngressGapCheckpoint(bot.appId, { healthyAt: T0, aliveAt: T0 });
    vi.setSystemTime(T0);
    start(bot);
    await drain();
    vi.setSystemTime(T0);
    hostedTunnel(bot, { revision: 1 });
    await drain();

    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_reorder_control', chatId, at: asked, mentions: [bot.openId] })]);

    // A late delivery at T0+9min lands BEFORE the delayed rev2 reconnect snapshot
    // is applied, advancing the mutable lastInboundAt.
    vi.setSystemTime(T0 + 9 * MIN);
    const eventBytes = hostedTestEvent('om_reorder_late');
    const envelope = hostedTestEnvelope(eventBytes, { appId: bot.appId });
    await deliverHostedLarkEnvelope(bot.appId, parseHostedLarkEnvelope(marshalHostedTestEnvelope(envelope, eventBytes)));
    await drain();
    expect(getLarkConnectionHealth(bot.appId)?.lastInboundAt).toBe(T0 + 9 * MIN);

    // rev2 is revision-contiguous (no gap) but is applied now, after the delivery.
    vi.setSystemTime(T0 + 10 * MIN);
    hostedTunnel(bot, { revision: 2, state: 'reconnecting' });
    vi.setSystemTime(T0 + 15 * MIN);
    hostedTunnel(bot, { revision: 3 });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_reorder_control']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('suppresses a one-second control blip after a long connected episode via controlOutageSince', async () => {
    // Kimi P2 #6: the episode anchor must not become the outage window. The
    // Dashboard-provided controlOutageSince bounds the blip to ~1s so the 2-minute
    // threshold suppresses any history scan despite a multi-hour connected episode.
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_short_blip';
    net.chats.set(bot.appId, [{ chatId }]);
    vi.setSystemTime(T0);
    start(bot);
    await drain();
    vi.setSystemTime(T0);
    hostedTunnel(bot, { revision: 1 });
    await drain();

    const blip = T0 + 3 * HOUR;
    vi.setSystemTime(blip);
    hostedTunnel(bot, { revision: 2, state: 'reconnecting', controlOutageSince: blip });
    vi.setSystemTime(blip + 1_000);
    hostedTunnel(bot, { revision: 3, controlOutageSince: blip });
    await drain();

    expect(turnIds(bot)).toEqual([]);
    expect(net.historyCalls).toEqual([]);
  });

  it('brand-new idle hosted bot plans a scan from the connected anchor on its first long outage', async () => {
    // No checkpoint and no inbound frame ever: only the connected anchor can bound
    // the outage that fully happens after the daemon came online.
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_idle_first_outage';
    net.chats.set(bot.appId, [{ chatId }]);
    vi.setSystemTime(T0);
    start(bot);
    await drain();
    vi.setSystemTime(T0);
    hostedTunnel(bot, { revision: 1 });
    await drain();

    // Control-only disconnect (no data T) well past the 2-minute threshold.
    vi.setSystemTime(T0 + 3 * MIN);
    hostedTunnel(bot, { revision: 2, state: 'reconnecting' });
    const asked = T0 + 4 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_idle_gap', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 6 * MIN);
    hostedTunnel(bot, { revision: 3 });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_idle_gap']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('offline snapshots revealing an earlier dataOutageSince widen the scan and recover the earlier message', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_earlier_t';
    net.chats.set(bot.appId, [{ chatId }]);
    // Daemon starts at T0+10min into an offline episode; first snapshot has no T.
    vi.setSystemTime(T0 + 10 * MIN);
    start(bot);
    await drain();
    vi.setSystemTime(T0 + 10 * MIN);
    hostedTunnel(bot, { revision: 1, state: 'reconnecting' });
    await drain();

    // The true data failure began at T0; a message at T0+5min was missed.
    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_earlier_t', chatId, at: asked, mentions: [bot.openId] })]);

    // A later offline snapshot reveals the earlier T.
    vi.setSystemTime(T0 + 11 * MIN);
    hostedTunnel(bot, {
      revision: 2,
      state: 'connected',
      dataState: 'reconnecting',
      dataOutageSince: T0,
    });
    vi.setSystemTime(T0 + 15 * MIN);
    hostedTunnel(bot, { revision: 3 });
    await drain();

    expect(turnIds(bot)).toEqual(['om_hosted_earlier_t']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 - 2 * MIN);
  });

  it('断线 7 小时后重连：窗口内真人 @ 经原入口处理一次，实时重推和同窗口第二遍都不重复', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_main';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    await drain();

    // 断线前实时收到并处理的一条 @。
    const live = { id: 'om_gap_live', chatId, at: T0 + 20_000, mentions: [bot.openId] };
    vi.setSystemTime(T0 + 20_000);
    await receive(bot, wsEvent(live));
    await drain();
    disconnect(bot, T0 + 40_000);

    const asked = T0 + 3 * HOUR;
    net.history.set(chatId, [
      row({ ...live, at: live.at }),
      row({ id: 'om_gap_asked', chatId, at: asked, mentions: [bot.openId], text: '帮我看下指标口径' }),
      row({ id: 'om_gap_chatter', chatId, at: asked + 1_000, text: '与 bot 无关的闲聊' }),
      row({ id: 'om_gap_command', chatId, at: asked + 2_000, mentions: [bot.openId], text: '/close' }),
      // 撤回的卡片行没有正文和 @；不能拿去拉卡片详情。
      row({ id: 'om_gap_recalled', chatId, at: asked + 3_000, deleted: true, msgType: 'interactive' }),
      row({ id: 'om_gap_answered', chatId, at: asked + 4_000, mentions: [bot.openId] }),
      row({ id: 'om_gap_answer', chatId, at: asked + 5_000, bot: bot.appId, parentId: 'om_gap_answered' }),
      // 之后任意一条 bot 消息都不能当作答过 om_gap_unrelated。
      row({ id: 'om_gap_unrelated', chatId, at: asked + 6_000, mentions: [bot.openId] }),
      row({ id: 'om_gap_later_bot', chatId, at: asked + 7_000, bot: bot.appId }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_live', 'om_gap_asked', 'om_gap_unrelated']);
    const recovered = bot.turns[1]!;
    expect(recovered.data.sender.sender_id.open_id).toBe(USER);
    expect(recovered.data.message.chat_id).toBe(chatId);
    expect(recovered.ctx.ingressGapDelivery).toEqual({ createdAt: asked });
    expect(bot.turns[0]!.ctx.ingressGapDelivery).toBeUndefined();
    const scan = checkpoint(bot);
    expect(scan.outageFrom).toBeUndefined();
    expect(scan.lastScan).toMatchObject({
      handedToEntry: 2,
      skipped: { deduped: 1, 'not-mentioned': 1, 'control-command': 1, recalled: 1, 'already-replied': 1, 'bot-sender': 2 },
    });

    // 飞书晚到的实时重推。
    await receive(bot, wsEvent({ id: 'om_gap_asked', chatId, at: asked, mentions: [bot.openId] }));
    await drain();
    // 同一窗口再跑一遍，同样交给原入口。
    const window = planIngressGapWindow(T0 + 40_000, Date.now())!;
    const again = await recoverIngressGapOnce({ larkAppId: bot.appId, window, dispatch: data => receive(bot, data) });
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_live', 'om_gap_asked', 'om_gap_unrelated']);
    expect(again.audit.handedToEntry).toBe(0);
  });

  it('不到 2 分钟的短断线不扫历史', async () => {
    const bot = newBot();
    net.chats.set(bot.appId, [{ chatId: 'oc_gap_short' }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 10_000, T0 + 20_000);
    await reconnect(bot, T0 + 90_000);

    expect(net.historyCalls).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('同一次断线中途的假重连：首轮补收被下一次断开打断时保留最早断点，最终重连补齐', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_flap';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_flap', chatId, at: T0 + 2 * HOUR, mentions: [bot.openId] })]);

    // 21:37 那种连上又马上死掉的连接：拉历史失败，随后看门狗重建。
    net.historyFailure.set(chatId, new Error('socket hang up'));
    vi.setSystemTime(T0 + 7 * HOUR);
    bot.link.lastInboundAt = T0 + 7 * HOUR;
    lifecycle(bot).onReconnected();
    await drain(5);
    disconnect(bot, T0 + 7 * HOUR, T0 + 7 * HOUR + 15 * 60_000);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);

    net.historyFailure.clear();
    await reconnect(bot, T0 + 8 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_flap']);
    expect(net.historyCalls.at(-1)!.startTimeMs).toBe(T0 + 30_000 - 2 * 60_000);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('补收中途某群失败：断点不前推，60 秒后重试跳过已补完的群，各消息只处理一次', async () => {
    const bot = newBot();
    net.chats.set(bot.appId, [{ chatId: 'oc_gap_a' }, { chatId: 'oc_gap_b' }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set('oc_gap_a', [row({ id: 'om_gap_a', chatId: 'oc_gap_a', at: T0 + HOUR, mentions: [bot.openId] })]);
    net.history.set('oc_gap_b', [row({ id: 'om_gap_b', chatId: 'oc_gap_b', at: T0 + HOUR, mentions: [bot.openId] })]);
    net.historyFailure.set('oc_gap_b', new Error('ETIMEDOUT'));

    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_a']);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);

    net.historyFailure.clear();
    const callsBeforeRetry = net.historyCalls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_a', 'om_gap_b']);
    expect(net.historyCalls.slice(callsBeforeRetry).map(call => call.chatId)).toEqual(['oc_gap_b']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('补收中途进程退出：重启后从同一断点重扫，已派发的由持久去重挡住，剩下的补上', async () => {
    const bot = newBot();
    net.chats.set(bot.appId, [{ chatId: 'oc_gap_a' }, { chatId: 'oc_gap_b' }]);
    const first = start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set('oc_gap_a', [row({ id: 'om_gap_a', chatId: 'oc_gap_a', at: T0 + HOUR, mentions: [bot.openId] })]);
    net.history.set('oc_gap_b', [row({ id: 'om_gap_b', chatId: 'oc_gap_b', at: T0 + HOUR, mentions: [bot.openId] })]);
    net.historyFailure.set('oc_gap_b', new Error('ETIMEDOUT'));
    await reconnect(bot, T0 + 7 * HOUR);
    first.close();
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);

    restartProcess();
    net.historyFailure.clear();
    vi.setSystemTime(T0 + 7 * HOUR + 5 * 60_000);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_a', 'om_gap_b']);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { deduped: 1 } });
  });

  it('正常停机 7 小时后启动：首次连上即从最后收帧处补收', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_restart';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    vi.setSystemTime(T0 + 10_000);
    first.close();

    restartProcess();
    net.history.set(chatId, [row({ id: 'om_gap_downtime', chatId, at: T0 + 3 * HOUR, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 7 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_downtime']);
    expect(net.historyCalls[0]!.startTimeMs).toBe(T0 - 2 * 60_000);
  });

  it('回看最多 24 小时，更早的消息不自动处理', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_cap';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    const now = T0 + 30 * HOUR;
    net.history.set(chatId, [
      row({ id: 'om_gap_too_old', chatId, at: now - 25 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_in_cap', chatId, at: now - 23 * HOUR, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, now);

    expect(turnIds(bot)).toEqual(['om_gap_in_cap']);
    expect(net.historyCalls[0]!.startTimeMs).toBe(now - INGRESS_GAP_MAX_WINDOW_MS);
    expect(checkpoint(bot).lastScan).toMatchObject({ capped: true, handedToEntry: 1 });
  });

  it('断线超过 8 小时：断点附近的消息去重记录已过期，无法确认是否处理过，跳过不派发', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_expired';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    // 断线前一分钟实时处理过的 @，它的去重记录 8 小时后过期。
    vi.setSystemTime(T0 + 60_000);
    await receive(bot, wsEvent({ id: 'om_gap_edge', chatId, at: T0 + 60_000, mentions: [bot.openId] }));
    await drain();
    disconnect(bot, T0 + 2 * 60_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_edge', chatId, at: T0 + 60_000, mentions: [bot.openId] }),
      row({ id: 'om_gap_after', chatId, at: T0 + HOUR, mentions: [bot.openId] }),
    ]);
    restartProcess();
    await reconnect(bot, T0 + 9 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_edge', 'om_gap_after']);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { deduped: 1 } });
  });

  it('回退到旧版本运行一段后再切回：从旧版本最后一次认领算起，不重扫它已收过的时段', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_rollback';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    vi.setSystemTime(T0 + 10_000);
    first.close();

    // 旧版本接手 5 小时，期间照常收消息（只写去重库，不写断点）。
    restartProcess();
    vi.setSystemTime(T0 + 5 * HOUR);
    const { claimMessageOnce } = await import('../src/services/seen-message-store.js');
    claimMessageOnce(bot.appId, 'om_gap_old_version');

    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_during_old', chatId, at: T0 + 3 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_after_old', chatId, at: T0 + 6 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 7 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_after_old']);
    expect(net.historyCalls[0]!.startTimeMs).toBe(T0 + 5 * HOUR - 2 * 60_000);
  });

  it('不同 bot 各按自己的 @、去重和回复判定', async () => {
    const a = newBot();
    const b = newBot();
    const chatId = 'oc_gap_shared';
    for (const bot of [a, b]) {
      net.chats.set(bot.appId, [{ chatId }]);
      start(bot);
      bot.link.lastInboundAt = T0;
      lifecycle(bot).onReady();
      disconnect(bot, T0 + 30_000);
    }
    net.history.set(chatId, [
      row({ id: 'om_gap_to_a', chatId, at: T0 + HOUR, mentions: [a.openId] }),
      row({ id: 'om_gap_to_b', chatId, at: T0 + HOUR + 1, mentions: [b.openId] }),
      row({ id: 'om_gap_to_both', chatId, at: T0 + HOUR + 2, mentions: [a.openId, b.openId] }),
      // a 已答过 om_gap_to_both；这不代表 b 答过。
      row({ id: 'om_gap_a_answer', chatId, at: T0 + HOUR + 3, bot: a.appId, parentId: 'om_gap_to_both' }),
    ]);
    await reconnect(a, T0 + 7 * HOUR);
    await reconnect(b, T0 + 7 * HOUR);

    expect(turnIds(a)).toEqual(['om_gap_to_a']);
    expect(turnIds(b)).toEqual(['om_gap_to_b', 'om_gap_to_both']);
  });

  it('补收仍走原准入：陌生人的 @ 不处理，也不因旧消息发授权申请卡', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_admission';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_stranger', chatId, at: T0 + HOUR, sender: STRANGER, mentions: [bot.openId] }),
      row({ id: 'om_gap_member', chatId, at: T0 + HOUR + 1, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_member']);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('历史接口缺 union_id：派发前按原发送者补齐，和长连接事件同形', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_union';
    net.chats.set(bot.appId, [{ chatId }]);
    net.unionLookup.mockImplementation(async (_app, openId) => openId === UNION_ONLY_USER
      ? { status: 'resolved', unionId: UNION }
      : { status: 'unavailable' });
    net.history.set(chatId, [
      row({ id: 'om_gap_union', chatId, at: T0 + HOUR, sender: UNION_ONLY_USER, mentions: [bot.openId] }),
      row({ id: 'om_gap_no_union', chatId, at: T0 + HOUR + 1, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 7 * HOUR);
    const dispatched: any[] = [];
    await recoverIngressGapOnce({
      larkAppId: bot.appId,
      window: planIngressGapWindow(T0, Date.now())!,
      dispatch: data => dispatched.push(data),
    });

    expect(dispatched.map(data => data.sender.sender_id)).toEqual([
      { open_id: UNION_ONLY_USER, union_id: UNION },
      { open_id: USER },
    ]);
  });

  it('查 union_id 暂时失败：这个群一条都不派发，断点保留等重试', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_union_retry';
    net.chats.set(bot.appId, [{ chatId }]);
    net.unionLookup.mockResolvedValue({ status: 'retryable', error: 'Lark union_id lookup failed: code=99991400' });
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_first', chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_second', chatId, at: T0 + HOUR + 1, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);
  });

  it('同一话题正忙时补收的消息排在后面，不打断当前轮，之后只处理一次', async () => {
    let releaseBusy!: () => void;
    const busy = new Promise<void>(resolve => { releaseBusy = resolve; });
    const bot = newBot({ handle: async data => { if (data.message.message_id === 'om_gap_busy') await busy; } });
    const chatId = 'oc_gap_busy';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [{
      ...row({ id: 'om_gap_queued', chatId, at: T0 + HOUR, mentions: [bot.openId], parentId: 'om_gap_topic' }),
      thread_id: 'omt_gap_topic',
    }]);

    // 重连后同一话题先到一条实时消息，它的轮次一直没结束。
    vi.setSystemTime(T0 + 7 * HOUR);
    const live = wsEvent({ id: 'om_gap_busy', chatId, at: T0 + 7 * HOUR, mentions: [bot.openId] });
    Object.assign(live.message, { root_id: 'om_gap_topic', parent_id: 'om_gap_topic', thread_id: 'omt_gap_topic' });
    await receive(bot, live);
    await drain();
    await reconnect(bot, T0 + 7 * HOUR + 1_000);
    expect(turnIds(bot)).toEqual(['om_gap_busy']);

    releaseBusy();
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_busy', 'om_gap_queued']);
    await reconnect(bot, T0 + 7 * HOUR + 2_000);
    expect(turnIds(bot)).toEqual(['om_gap_busy', 'om_gap_queued']);
  });

  it('托管 primary 首个快照离线时保持恢复门禁，首次在线后补扫启动窗口', async () => {
    const bot = newBot({ hostedPlatformUrl: 'https://platform.test' });
    const chatId = 'oc_hosted_primary_startup_gap';
    net.chats.set(bot.appId, [{ chatId }]);
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const enqueuePrimaryRecovery = vi.fn(async () => ({ kind: 'inserted' as const }));
    const runtime = createLarkEventDispatcherRuntime(bot.appId, 'secret', bot.handlers, 'feishu', undefined, {
      enqueuePrimary, enqueuePrimaryRecovery, primaryRecoverySettleMs: 0,
    });
    cleanups.push(() => runtime.close());
    const leadership = new AbortController();
    const recovery = runtime.connectPrimary({ signal: leadership.signal });
    hostedTunnel(bot, { revision: 1, state: 'reconnecting' });
    await drain(2);

    const asked = T0 + 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hosted_primary_startup_gap', chatId, at: asked, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 5 * MIN + 10_000);
    hostedTunnel(bot, { revision: 2 });
    await recovery.ready;
    await drain();

    expect(enqueuePrimaryRecovery).toHaveBeenCalledWith(expect.objectContaining({
      eventId: `im.message.receive_v1:${bot.appId}:om_hosted_primary_startup_gap`,
    }));
    leadership.abort();
  });

  it('primary 模式不启用单机补收：不写断点、不扫历史', async () => {
    const bot = newBot();
    net.chats.set(bot.appId, [{ chatId: 'oc_gap_primary' }]);
    net.history.set('oc_gap_primary', [row({ id: 'om_gap_primary', chatId: 'oc_gap_primary', at: T0 + HOUR, mentions: [bot.openId] })]);
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    start(bot, { enqueuePrimary, primaryRecoverySettleMs: 0 });
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    disconnect(bot, T0 + 30_000);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(existsSync(join(config.session.dataDir, 'dedup', `ingress-gap-${bot.appId}.json`))).toBe(false);
    expect(net.historyCalls).toEqual([]);
    expect(bot.turns).toEqual([]);
  });
});

describe('同行 Bot 消息的断流补收', () => {
  const PEER_APP = 'cli_gap_peer_bot';
  const PEER_OPEN_ID = 'ou_gap_peer_bot';

  async function recover(bot: Bot, chatId: string, messages: any[]) {
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, messages);
    await reconnect(bot, T0 + 7 * HOUR);
  }

  function nativeAtCard(botOpenId: string) {
    return { elements: [[
      { tag: 'at', user_id: botOpenId, user_name: 'Receiver' },
      { tag: 'text', text: ' please review the native body mention' },
    ]] };
  }

  function listedCardWithoutMentions(input: {
    id: string; chatId: string; at: number; appId: string; openId: string; botOpenId: string;
  }) {
    const listed = row({
      id: input.id, chatId: input.chatId, at: input.at,
      bot: input.appId, botOpenId: input.openId, msgType: 'interactive',
    });
    listed.mentions = [];
    listed.body.content = JSON.stringify({ text: '请升级至最新版本客户端，以查看内容' });
    net.messageDetails.set(input.id, {
      ...listed,
      body: { content: JSON.stringify(nativeAtCard(input.botOpenId)) },
      mentions: [{ key: '@_user_1', name: 'Receiver', id: { open_id: input.botOpenId } }],
    });
    return listed;
  }

  it('没有任何同行 Bot 触发能力时保持原行为：显式 @ 也仍判 bot-sender，且不补查身份', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_bot_default_deny';
    await recover(bot, chatId, [
      row({ id: 'om_gap_bot_default_at', chatId, at: T0 + HOUR, bot: 'cli_gap_unknown_bot', botOpenId: 'ou_gap_unknown_bot', mentions: [bot.openId] }),
      row({ id: 'om_gap_bot_default_plain', chatId, at: T0 + HOUR + 1, bot: 'cli_gap_unknown_bot', botOpenId: 'ou_gap_unknown_bot' }),
      row({ id: 'om_gap_bot_default_self', chatId, at: T0 + HOUR + 2, bot: bot.appId, mentions: [bot.openId] }),
    ]);

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 0, skipped: { 'bot-sender': 3 } });
    expect(net.unionLookup).not.toHaveBeenCalled();
  });

  it('授权同行 Bot 的文本和富文本 @ 经原入口补派；自身、未 @、陌生 Bot、已回复和无关卡片不补派', async () => {
    const bot = newBot({ allowedUsers: [USER, PEER_OPEN_ID] });
    const chatId = 'oc_gap_bot_peer_review';
    const post = row({ id: 'om_gap_bot_peer_post', chatId, at: T0 + HOUR + 1, bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'post' });
    post.body.content = JSON.stringify({ zh_cn: { title: '新 PR 首审', content: [[
      { tag: 'at', user_id: bot.openId, user_name: 'Botmux reviewer' },
      { tag: 'text', text: ' 请审查 botmux#5895' },
    ]] } });
    const footerOnlyCard = row({
      id: 'om_gap_bot_footer_only', chatId, at: T0 + HOUR + 9,
      bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive', mentions: [bot.openId],
    });
    footerOnlyCard.body.content = JSON.stringify({ elements: [
      [{ tag: 'text', text: 'Task complete' }],
      [
        { tag: 'text', text: `botmux ·${REPLY_CARD_FOOTER_MARKER} Sent to: ` },
        { tag: 'at', user_id: PEER_OPEN_ID, user_name: 'Reviewer' },
      ],
    ] });
    await recover(bot, chatId, [
      row({ id: 'om_gap_bot_peer_text', chatId, at: T0 + HOUR, text: '请审查 botmux#5899', bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
      post,
      row({ id: 'om_gap_bot_peer_answered', chatId, at: T0 + HOUR + 2, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
      row({ id: 'om_gap_bot_peer_answer', chatId, at: T0 + HOUR + 3, bot: bot.appId, parentId: 'om_gap_bot_peer_answered' }),
      row({ id: 'om_gap_bot_peer_plain', chatId, at: T0 + HOUR + 4, bot: PEER_APP, botOpenId: PEER_OPEN_ID }),
      row({ id: 'om_gap_bot_stranger_at', chatId, at: T0 + HOUR + 5, bot: 'cli_gap_stranger_bot', botOpenId: 'ou_gap_stranger_bot', mentions: [bot.openId] }),
      ...Array.from({ length: 3 }, (_, index) => row({
        id: `om_gap_bot_stream_card_${index}`, chatId, at: T0 + HOUR + 6 + index,
        bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive', parentId: 'om_gap_peer_stream_root',
      })),
      footerOnlyCard,
    ]);

    expect(turnIds(bot)).toEqual(['om_gap_bot_peer_text', 'om_gap_bot_peer_post']);
    expect(bot.turns.map(turn => turn.data.sender.sender_id.open_id)).toEqual([PEER_OPEN_ID, PEER_OPEN_ID]);
    expect(bot.turns.map(turn => turn.ctx.ingressGapDelivery)).toEqual([
      { createdAt: T0 + HOUR }, { createdAt: T0 + HOUR + 1 },
    ]);
    expect(checkpoint(bot).lastScan).toMatchObject({
      handedToEntry: 2,
      skipped: { 'already-replied': 1, 'bot-sender': 7 },
    });
    // 文本/富文本候选不需要联系人补查；无 @ 的流式卡片也不拉详情（mock 会在详情请求时抛错）。
    expect(net.unionLookup).not.toHaveBeenCalled();
    expect(net.detailCalls).toEqual([]);

    // 飞书晚到的实时重推和同窗口第二遍都由原入口的持久去重挡住。
    const late = { ...bot.turns[0]!.data };
    delete late.__durableRecovery;
    await receive(bot, late);
    await drain();
    const again = await recoverIngressGapOnce({
      larkAppId: bot.appId,
      window: planIngressGapWindow(T0 + 30_000, Date.now())!,
      dispatch: data => receive(bot, data),
    });
    await drain();
    expect(again.audit.skipped).toMatchObject({ deduped: 2 });
    expect(turnIds(bot)).toEqual(['om_gap_bot_peer_text', 'om_gap_bot_peer_post']);
  });

  it('群消息监听可接收未 @ 的同行 Bot 消息，但显式 @ 仍交给普通授权门而不是旁听', async () => {
    const bot = newBot({ config: { globalMessageListener: {
      enabled: true,
      prompt: '记录这条同行 Bot 消息',
      senderPolicy: { includeSenderTypes: ['bot'] },
    } } });
    const chatId = 'oc_gap_bot_listener';
    await recover(bot, chatId, [
      row({ id: 'om_gap_bot_listener_plain', chatId, at: T0 + HOUR, text: 'CI 构建完成', bot: PEER_APP, botOpenId: PEER_OPEN_ID }),
      row({ id: 'om_gap_bot_listener_at', chatId, at: T0 + HOUR + 1, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
      row({ id: 'om_gap_bot_listener_self', chatId, at: T0 + HOUR + 2, bot: bot.appId }),
    ]);

    expect(turnIds(bot)).toEqual(['om_gap_bot_listener_plain']);
    expect(bot.turns[0]!.ctx.messageListener).toBeDefined();
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { 'bot-sender': 2 } });
  });

  it('显式 @ 命中定时任务消息触发规则时交回原入口，由任务处理器消费且不另开普通轮次', async () => {
    const hasScheduleMessageTrigger = vi.fn((input: { messageId: string }) => input.messageId === 'om_gap_bot_schedule');
    const handleScheduleMessageTrigger = vi.fn(async () => true);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const chatId = 'oc_gap_bot_schedule';
    await recover(bot, chatId, [
      row({ id: 'om_gap_bot_schedule', chatId, at: T0 + HOUR, text: '请按创建人身份取数', bot: 'cli_gap_mail_bot', botOpenId: 'ou_gap_mail_bot', mentions: [bot.openId] }),
      row({ id: 'om_gap_bot_schedule_miss', chatId, at: T0 + HOUR + 1, bot: 'cli_gap_mail_bot', botOpenId: 'ou_gap_mail_bot', mentions: [bot.openId] }),
    ]);

    expect(hasScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({
      larkAppId: bot.appId, chatId, messageId: 'om_gap_bot_schedule',
      sender: expect.objectContaining({ openId: 'ou_gap_mail_bot', appId: 'cli_gap_mail_bot' }),
    }));
    expect(handleScheduleMessageTrigger).toHaveBeenCalledOnce();
    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { 'bot-sender': 1 } });
  });

  it('授权 Bot 卡片列表缺 mentions 时先补详情，再识别正文原生 @ 并补派', async () => {
    const bot = newBot({ allowedUsers: [USER, PEER_OPEN_ID] });
    const chatId = 'oc_gap_card_native_at';
    const missedId = 'om_gap_card_history_native_at';
    await recover(bot, chatId, [listedCardWithoutMentions({
      id: missedId, chatId, at: T0 + HOUR, appId: PEER_APP, openId: PEER_OPEN_ID, botOpenId: bot.openId,
    })]);

    expect(net.detailCalls).toContain(missedId);
    expect(turnIds(bot)).toEqual([missedId]);
    expect(bot.turns[0]!.ctx.ingressGapDelivery).toEqual({ createdAt: T0 + HOUR });
  });

  it('定时任务发送 Bot 的缺 mentions 卡片补详情后，由正文原生 @ 命中任务处理器', async () => {
    const hasScheduleMessageTrigger = vi.fn(() => true);
    const handleScheduleMessageTrigger = vi.fn(async () => true);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const chatId = 'oc_gap_card_schedule_native_at';
    const missedId = 'om_gap_card_schedule_history_native_at';
    await recover(bot, chatId, [listedCardWithoutMentions({
      id: missedId, chatId, at: T0 + HOUR, appId: 'cli_gap_card_schedule_peer', openId: 'ou_gap_card_schedule_peer', botOpenId: bot.openId,
    })]);

    expect(net.detailCalls).toContain(missedId);
    expect(handleScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({ messageId: missedId }));
    expect(turnIds(bot)).toEqual([]);
  });

  it('定时任务详情正文参与精确关键词匹配，不以列表占位文本误拒合法触发', async () => {
    const peerApp = 'cli_gap_real_schedule_peer';
    const peerOpenId = 'ou_gap_real_schedule_peer';
    const chatId = 'oc_gap_real_schedule_keyword';
    const id = 'om_gap_real_schedule_keyword';
    const task = { id: 'task_real_keyword', messageTrigger: {
      chatId, senderIds: [peerOpenId], includeKeywords: ['please review'],
    } } as any;
    const hasScheduleMessageTrigger = vi.fn((input: any) => (input.content === undefined
      ? matchMessageTriggerSenderTasks([task], input)
      : matchMessageTriggerTasks([task], input)).length > 0);
    const handleScheduleMessageTrigger = vi.fn(async (input: any) =>
      matchMessageTriggerTasks([task], input).length > 0);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    await recover(bot, chatId, [listedCardWithoutMentions({
      id, chatId, at: T0 + HOUR, appId: peerApp, openId: peerOpenId, botOpenId: bot.openId,
    })]);

    expect(net.detailCalls).toContain(id);
    expect(handleScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({
      messageId: id, content: expect.stringContaining('please review'),
    }));
  });

  it('定时任务 sender-only 预匹配不绕过详情正文的内容不匹配', async () => {
    const peerApp = 'cli_gap_real_schedule_mismatch';
    const peerOpenId = 'ou_gap_real_schedule_mismatch';
    const chatId = 'oc_gap_real_schedule_mismatch';
    const id = 'om_gap_real_schedule_mismatch';
    const task = { id: 'task_real_mismatch', messageTrigger: {
      chatId, senderIds: [peerOpenId], includeKeywords: ['please review'],
    } } as any;
    const hasScheduleMessageTrigger = vi.fn((input: any) => (input.content === undefined
      ? matchMessageTriggerSenderTasks([task], input)
      : matchMessageTriggerTasks([task], input)).length > 0);
    const handleScheduleMessageTrigger = vi.fn(async (input: any) =>
      matchMessageTriggerTasks([task], input).length > 0);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const listed = listedCardWithoutMentions({
      id, chatId, at: T0 + HOUR, appId: peerApp, openId: peerOpenId, botOpenId: bot.openId,
    });
    net.messageDetails.get(id).body.content = JSON.stringify({ elements: [[
      { tag: 'at', user_id: bot.openId, user_name: 'Receiver' },
      { tag: 'text', text: ' unrelated status only' },
    ]] });
    await recover(bot, chatId, [listed]);

    expect(net.detailCalls).toContain(id);
    expect(handleScheduleMessageTrigger).not.toHaveBeenCalled();
    expect(turnIds(bot)).toEqual([]);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('详情正文里的控制命令与普通文本同口径抑制，不触发定时任务', async () => {
    const peerApp = 'cli_gap_control_card_peer';
    const peerOpenId = 'ou_gap_control_card_peer';
    const chatId = 'oc_gap_control_card';
    const hasScheduleMessageTrigger = vi.fn(() => true);
    const handleScheduleMessageTrigger = vi.fn(async () => true);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const commands = ['/close', '/restart', '/compact'];
    const cards = commands.map((command, index) => {
      const id = `om_gap_control_card_${index}`;
      const listed = listedCardWithoutMentions({
        id, chatId, at: T0 + HOUR + index + 1, appId: peerApp, openId: peerOpenId, botOpenId: bot.openId,
      });
      net.messageDetails.get(id).body.content = JSON.stringify({ elements: [[
        { tag: 'at', user_id: bot.openId, user_name: 'Receiver' },
        { tag: 'text', text: ` ${command}` },
      ]] });
      return listed;
    });
    await recover(bot, chatId, [
      row({ id: 'om_gap_control_text_close', chatId, at: T0 + HOUR, text: '/close', bot: peerApp, botOpenId: peerOpenId, mentions: [bot.openId] }),
      ...cards,
    ]);

    expect(handleScheduleMessageTrigger).not.toHaveBeenCalled();
    expect(turnIds(bot)).toEqual([]);
    expect(net.outbound).not.toHaveBeenCalled();
    expect(net.detailCalls).toHaveLength(3);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 0, skipped: { 'control-command': 4 } });
  });

  it('union 等待期间才获准的缺 mentions 卡片会二次 hydrate 后补派', async () => {
    const peerApp = 'cli_gap_late_card_auth';
    const peerOpenId = 'ou_gap_late_card_auth';
    const bot = newBot();
    const chatId = 'oc_gap_late_card_auth';
    const humanId = 'om_gap_late_card_human';
    const cardId = 'om_gap_late_card_auth';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: humanId, chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      listedCardWithoutMentions({ id: cardId, chatId, at: T0 + HOUR + 1, appId: peerApp, openId: peerOpenId, botOpenId: bot.openId }),
    ]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);
    expect(net.unionLookup).toHaveBeenCalledTimes(1);
    expect(net.detailCalls).toEqual([]);

    const state = getBot(bot.appId);
    state.resolvedAllowedUsers.push(peerOpenId);
    state.config.allowedUsers = [...(state.config.allowedUsers ?? []), peerOpenId];
    slowUnion.resolve({ status: 'unavailable' });
    await drain();

    expect(net.detailCalls).toContain(cardId);
    expect(turnIds(bot)).toContain(cardId);
  });

  it('真人 union 等待期间开启授权、监听和定时任务：派发前重算，Bot 消息不按旧 verdict 漏掉', async () => {
    let scheduleEnabled = false;
    const hasScheduleMessageTrigger = vi.fn(() => scheduleEnabled);
    const handleScheduleMessageTrigger = vi.fn(async (input: { messageId: string }) => input.messageId === 'om_gap_late_enable_schedule');
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const chatId = 'oc_gap_late_enable';
    const humanId = 'om_gap_late_enable_human';
    const authId = 'om_gap_late_enable_auth';
    const scheduleId = 'om_gap_late_enable_schedule';
    const listenerId = 'om_gap_late_enable_listener';
    const authOpenId = 'ou_gap_late_auth';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: humanId, chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      row({ id: authId, chatId, at: T0 + HOUR + 1, bot: 'cli_gap_late_auth', botOpenId: authOpenId, mentions: [bot.openId] }),
      row({ id: scheduleId, chatId, at: T0 + HOUR + 2, bot: 'cli_gap_late_schedule', botOpenId: 'ou_gap_late_schedule', mentions: [bot.openId] }),
      row({ id: listenerId, chatId, at: T0 + HOUR + 3, bot: 'cli_gap_late_listener', botOpenId: 'ou_gap_late_listener' }),
    ]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);
    expect(net.unionLookup).toHaveBeenCalledTimes(1);

    const state = getBot(bot.appId);
    state.resolvedAllowedUsers.push(authOpenId);
    state.config.allowedUsers = [...(state.config.allowedUsers ?? []), authOpenId];
    state.config.globalMessageListener = {
      enabled: true, prompt: 'record late-enabled bot message', senderPolicy: { includeSenderTypes: ['bot'] },
    };
    scheduleEnabled = true;
    slowUnion.resolve({ status: 'unavailable' });
    await drain();

    expect(turnIds(bot)).toEqual([humanId, authId, listenerId]);
    expect(handleScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({ messageId: scheduleId }));
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 4 });
  });

  it('真人 union 等待期间撤销 Bot 授权：不按旧 verdict 派发、不认领，也不发历史授权卡', async () => {
    const peerOpenId = 'ou_gap_revoke_peer';
    const bot = newBot({ allowedUsers: [USER, peerOpenId] });
    const chatId = 'oc_gap_revoke_during_union';
    const humanId = 'om_gap_revoke_human';
    const botId = 'om_gap_revoke_bot';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: humanId, chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      row({ id: botId, chatId, at: T0 + HOUR + 1, bot: 'cli_gap_revoke_peer', botOpenId: peerOpenId, mentions: [bot.openId] }),
    ]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);

    const state = getBot(bot.appId);
    state.resolvedAllowedUsers = state.resolvedAllowedUsers.filter(id => id !== peerOpenId);
    state.config.allowedUsers = (state.config.allowedUsers ?? []).filter(id => id !== peerOpenId);
    slowUnion.resolve({ status: 'unavailable' });
    await drain();

    expect(turnIds(bot)).toEqual([humanId]);
    expect(hasClaimedMessage(bot.appId, botId)).toBe(false);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('首次 defaultOncall 群的 Bot @ 也交回原入口自动绑定并补派', async () => {
    const peerApp = 'cli_gap_oncall_peer';
    const peerOpenId = 'ou_gap_oncall_peer';
    const bot = newBot({ config: { defaultOncall: { enabled: true, workingDir: process.cwd() } } });
    const configPath = join(config.session.dataDir, 'bots-gap-oncall.json');
    mkdirSync(config.session.dataDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: bot.appId, larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: [USER],
      defaultOncall: { enabled: true, workingDir: process.cwd() },
    }]));
    vi.stubEnv('BOTS_CONFIG', configPath);
    loadBotConfigs();
    cleanups.push(() => vi.unstubAllEnvs());
    const chatId = 'oc_gap_oncall_first_gap';
    await recover(bot, chatId, [row({
      id: 'om_gap_oncall_history', chatId, at: T0 + HOUR,
      bot: peerApp, botOpenId: peerOpenId, mentions: [bot.openId],
    })]);

    await vi.waitFor(() => expect(turnIds(bot)).toContain('om_gap_oncall_history'));
    expect(turnIds(bot)).toEqual(['om_gap_oncall_history']);
    expect(getBot(bot.appId).config.oncallChats?.some(chat => chat.chatId === chatId)).toBe(true);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('受控 bots-info 中的冷启动兄弟可进入原入口严格解析，未注册于当前进程也不提前丢弃', async () => {
    const peerApp = 'cli_gap_unregistered_cold_sibling';
    const peerOpenId = 'ou_gap_unregistered_cold_sibling';
    const bot = newBot();
    mkdirSync(config.session.dataDir, { recursive: true });
    writeFileSync(join(config.session.dataDir, 'bots-info.json'), JSON.stringify([{
      larkAppId: peerApp, botOpenId: peerOpenId, botName: 'Cold sibling', botAvatarUrl: null, cliId: 'claude-code',
    }]));
    cleanups.push(() => rmSync(join(config.session.dataDir, 'bots-info.json'), { force: true }));
    net.siblingLookup.mockImplementation(async (_app, _chatId, openId) => openId === peerOpenId
      ? { ok: true, larkAppId: peerApp, botName: 'Cold sibling', senderOpenId: peerOpenId }
      : { ok: false, reason: 'not_sibling' });
    const chatId = 'oc_gap_cold_sibling_history';
    await recover(bot, chatId, [row({
      id: 'om_gap_cold_sibling_history', chatId, at: T0 + HOUR,
      bot: peerApp, botOpenId: peerOpenId, mentions: [bot.openId],
    })]);

    expect(turnIds(bot)).toEqual(['om_gap_cold_sibling_history']);
    expect(net.siblingLookup).toHaveBeenCalledWith(bot.appId, chatId, peerOpenId);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('宽松兄弟候选经严格解析失败时，历史补收交回入口但不补发旧授权卡', async () => {
    const peerApp = 'cli_gap_loose_sibling_strict_fail';
    const peerOpenId = 'ou_gap_loose_sibling_strict_fail';
    const bot = newBot();
    mkdirSync(config.session.dataDir, { recursive: true });
    writeFileSync(join(config.session.dataDir, 'bots-info.json'), JSON.stringify([{
      larkAppId: peerApp, botOpenId: peerOpenId, botName: 'Loose sibling', botAvatarUrl: null, cliId: 'claude-code',
    }]));
    cleanups.push(() => rmSync(join(config.session.dataDir, 'bots-info.json'), { force: true }));
    // 预匹配只做宽松候选：严格解析（实时花名册 + 唯一名 + open_id 回绑）失败，
    // 例如兄弟已离群、名字漂移或实时接口不可用。
    const chatId = 'oc_gap_loose_sibling_strict_fail';
    await recover(bot, chatId, [row({
      id: 'om_gap_loose_sibling_strict_fail', chatId, at: T0 + HOUR,
      bot: peerApp, botOpenId: peerOpenId, mentions: [bot.openId],
    })]);
    await drain();

    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1 });
    expect(net.siblingLookup).toHaveBeenCalledWith(bot.appId, chatId, peerOpenId);
    expect(turnIds(bot)).toEqual([]);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('Bot 恢复边界：ingress-gap 直接 @ 受 BotLoopBreaker 限量，source-only 恢复保持原豁免且不回发历史提示', async () => {
    const bot = newBot({
      allowedUsers: [USER, PEER_OPEN_ID],
      config: { botLoopBreaker: { enabled: true, limit: 1 } },
    });
    const chatId = 'oc_gap_loop_breaker_regression';
    const topic = { rootId: 'om_gap_loop_root', threadId: 'omt_gap_loop_root' };
    await online(bot);
    for (const [index, at] of [T0 + 20_000, T0 + 21_000].entries()) {
      vi.setSystemTime(at);
      const live = wsEvent({ id: `om_gap_loop_live_${index}`, chatId, at, mentions: [bot.openId], topic });
      live.sender = { sender_type: 'app', sender_id: { open_id: PEER_OPEN_ID, app_id: PEER_APP } };
      await receive(bot, live);
      await drain();
    }
    expect(turnIds(bot)).toEqual(['om_gap_loop_live_0']);
    const outboundAfterLive = net.outbound.mock.calls.length;

    disconnect(bot, T0 + 40_000);
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [0, 1].map(index => row({
      id: `om_gap_loop_history_${index}`, chatId, at: T0 + HOUR + index,
      bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId], topic,
    })));
    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_loop_live_0', 'om_gap_loop_history_0']);

    // 只带 source 的 durable recovery 不是本次收紧对象，保持既有熔断豁免。
    for (const index of [0, 1]) {
      const primary = wsEvent({
        id: `om_gap_primary_only_${index}`, chatId, at: T0 + 7 * HOUR + index,
        mentions: [bot.openId], topic,
      });
      primary.sender = { sender_type: 'app', sender_id: { open_id: PEER_OPEN_ID, app_id: PEER_APP } };
      primary.__durableRecovery = { source: 'lark-history' };
      await receive(bot, primary);
      await drain();
    }
    expect(turnIds(bot)).toEqual([
      'om_gap_loop_live_0', 'om_gap_loop_history_0', 'om_gap_primary_only_0', 'om_gap_primary_only_1',
    ]);
    expect(net.outbound).toHaveBeenCalledTimes(outboundAfterLive);
  });

  it('Bot 恢复边界：已去重卡片不补详情，其它卡片详情持续失败也不阻断同群有效消息', async () => {
    const bot = newBot({ allowedUsers: [USER, PEER_OPEN_ID] });
    start(bot);
    const chatId = 'oc_gap_hydration_failure_isolation';
    const dedupedCardId = 'om_gap_deduped_card_detail';
    const failedCardId = 'om_gap_failed_card_detail';
    const validId = 'om_gap_valid_after_failed_cards';
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [
      row({ id: dedupedCardId, chatId, at: T0 + HOUR, bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive' }),
      row({ id: failedCardId, chatId, at: T0 + HOUR + 1, bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive' }),
      row({ id: validId, chatId, at: T0 + HOUR + 2, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
    ]);
    claimMessageOnce(bot.appId, dedupedCardId);
    const window = planIngressGapWindow(T0 + 30_000, T0 + 7 * HOUR)!;

    await expect(recoverIngressGapOnce({ larkAppId: bot.appId, window, dispatch: data => receive(bot, data) }))
      .rejects.toThrow('hydration failed');
    await drain();

    expect(net.detailCalls).not.toContain(dedupedCardId);
    expect(net.detailCalls).toContain(failedCardId);
    expect(turnIds(bot)).toEqual([validId]);
  });

  it('Bot 恢复边界：跨群跟随话题的 callerless Bot 续聊实时可收且断流后补收', async () => {
    const followedRootMessageId = 'om_gap_cross_chat_dispatch';
    const resolveCrossChatFollowedThread = vi.fn(() => ({
      sourceSessionId: 'sess-gap-source', sourceChatId: 'oc_gap_source', followedChatId: 'oc_gap_cross_chat_task',
      followedRootMessageId, followThreadEpoch: 'epoch-gap', scope: 'chat' as const, anchor: 'oc_gap_source',
    }));
    const bot = newBot({ extraHandlers: { resolveCrossChatFollowedThread } as Partial<EventHandlers> });
    const chatId = 'oc_gap_cross_chat_task';
    await online(bot);
    const live = wsEvent({
      id: 'om_gap_cross_chat_live', chatId, at: T0 + 20_000, mentions: [bot.openId],
      topic: { rootId: followedRootMessageId, threadId: 'omt_gap_cross_chat' },
    });
    live.sender = { sender_type: 'app', sender_id: { open_id: PEER_OPEN_ID, app_id: PEER_APP } };
    await receive(bot, live);
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_cross_chat_live']);
    expect(bot.turns[0]!.ctx.crossChatThreadFollowUp).toBeDefined();

    disconnect(bot, T0 + 40_000);
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [row({
      id: 'om_gap_cross_chat_history', chatId, at: T0 + HOUR,
      bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId],
      topic: { rootId: followedRootMessageId, threadId: 'omt_gap_cross_chat' },
    })]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_cross_chat_live', 'om_gap_cross_chat_history']);
    expect(bot.turns[1]!.ctx.crossChatThreadFollowUp).toBeDefined();
    expect(resolveCrossChatFollowedThread).toHaveBeenCalled();
  });

  it('Bot 恢复边界：授权 Bot 的 App ID 替身消息经双视图解析后补收', async () => {
    const targetAppId = 'cli_gapexternalsubstitute';
    const targetOpenId = 'ou_gap_external_substitute';
    const bot = newBot({
      allowedUsers: [USER, PEER_OPEN_ID],
      config: { substituteMode: { enabled: true, targets: [{ appId: targetAppId }] } },
    });
    const chatId = 'oc_gap_bot_substitute_regression';
    const installViews = (id: string, at: number) => {
      const history = row({
        id, chatId, at, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [targetOpenId],
      });
      net.messageDetails.set(id, (options: any) => ({
        items: [{
          ...history,
          mentions: options?.userIdType === 'open_id'
            ? [{ key: '@_user_1', id: targetAppId, id_type: 'app_id', name: 'External' }]
            : history.mentions,
        }],
      }));
      return history;
    };
    await online(bot);
    const live = wsEvent({ id: 'om_gap_bot_substitute_live', chatId, at: T0 + 20_000, mentions: [targetOpenId] });
    live.sender = { sender_type: 'app', sender_id: { open_id: PEER_OPEN_ID, app_id: PEER_APP } };
    installViews(live.message.message_id, T0 + 20_000);
    await receive(bot, live);
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_bot_substitute_live']);
    expect(bot.turns[0]!.ctx.substituteTrigger).toBeDefined();

    disconnect(bot, T0 + 40_000);
    const missed = installViews('om_gap_bot_substitute_history', T0 + HOUR);
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [missed]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_bot_substitute_live', 'om_gap_bot_substitute_history']);
    expect(bot.turns[1]!.ctx.substituteTrigger).toBeDefined();
  });

  it('Bot 恢复边界：listener-only Bot 卡片补详情后按权威正文匹配关键词', async () => {
    const bot = newBot({ config: { globalMessageListener: {
      enabled: true,
      prompt: '记录 CI 结果',
      senderPolicy: { includeSenderTypes: ['bot'] },
      messagePolicy: { includeMsgTypes: ['interactive'] },
      contentPolicy: { includeKeywords: ['CI_BUILD_OK'] },
    } } });
    const chatId = 'oc_gap_listener_card_regression';
    const detail = (id: string, at: number) => ({
      ...row({ id, chatId, at, bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive' }),
      body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: 'CI_BUILD_OK' }]] }) },
      mentions: [],
    });
    await online(bot);
    const live = wsEvent({ id: 'om_gap_listener_card_live', chatId, at: T0 + 20_000, mentions: [] });
    live.sender = { sender_type: 'app', sender_id: { open_id: PEER_OPEN_ID, app_id: PEER_APP } };
    live.message.message_type = 'interactive';
    live.message.content = JSON.stringify({ elements: [[{ tag: 'text', text: 'CI_BUILD_OK' }]] });
    await receive(bot, live);
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_listener_card_live']);
    expect(bot.turns[0]!.ctx.messageListener).toBeDefined();

    disconnect(bot, T0 + 40_000);
    const missed = row({
      id: 'om_gap_listener_card_history', chatId, at: T0 + HOUR,
      bot: PEER_APP, botOpenId: PEER_OPEN_ID, msgType: 'interactive',
    });
    missed.body.content = JSON.stringify({ text: '请升级至最新版本客户端，以查看内容' });
    net.messageDetails.set(missed.message_id, detail(missed.message_id, T0 + HOUR));
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [missed]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_listener_card_live', 'om_gap_listener_card_history']);
    expect(bot.turns[1]!.ctx.messageListener).toBeDefined();
  });

  it('Bot 恢复边界：nonsupport 历史行使用详情真实 msg_type 做定时任务精确匹配', async () => {
    const peerApp = 'cli_gap_nonsupport_schedule_peer';
    const peerOpenId = 'ou_gap_nonsupport_schedule_peer';
    const chatId = 'oc_gap_nonsupport_schedule_regression';
    const task = { id: 'task_nonsupport_type', messageTrigger: {
      chatId, senderIds: [peerOpenId], includeKeywords: ['please review'],
    } } as any;
    const hasScheduleMessageTrigger = vi.fn((input: any) => (input.content === undefined
      ? matchMessageTriggerSenderTasks([task], input)
      : matchMessageTriggerTasks([task], input)).length > 0);
    const handleScheduleMessageTrigger = vi.fn(async (input: any) =>
      matchMessageTriggerTasks([task], input).length > 0);
    const bot = newBot({ extraHandlers: { hasScheduleMessageTrigger, handleScheduleMessageTrigger } as Partial<EventHandlers> });
    const postContent = () => JSON.stringify({ zh_cn: { title: '', content: [[
      { tag: 'at', user_id: bot.openId, user_name: 'Receiver' },
      { tag: 'text', text: ' please review' },
    ]] } });
    const detail = (id: string, at: number) => ({
      ...row({ id, chatId, at, bot: peerApp, botOpenId: peerOpenId, msgType: 'post' }),
      body: { content: postContent() },
      mentions: [{ key: '@_user_1', id: bot.openId, id_type: 'open_id', name: 'Receiver' }],
    });
    await online(bot);
    const live = wsEvent({ id: 'om_gap_nonsupport_live', chatId, at: T0 + 20_000, mentions: [] });
    live.sender = { sender_type: 'app', sender_id: { open_id: peerOpenId, app_id: peerApp } };
    live.message.message_type = 'post';
    live.message.content = postContent();
    live.message.mentions = [{ key: '@_user_1', id: { open_id: bot.openId }, name: 'Receiver' }];
    await receive(bot, live);
    await drain();
    expect(handleScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_gap_nonsupport_live' }));

    disconnect(bot, T0 + 40_000);
    const missed = row({
      id: 'om_gap_nonsupport_history', chatId, at: T0 + HOUR,
      bot: peerApp, botOpenId: peerOpenId, msgType: 'nonsupport',
    });
    missed.body.content = JSON.stringify({ text: '请升级至最新版本客户端，以查看内容' });
    net.messageDetails.set(missed.message_id, detail(missed.message_id, T0 + HOUR));
    net.chats.set(bot.appId, [{ chatId }]);
    net.history.set(chatId, [missed]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(handleScheduleMessageTrigger).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_gap_nonsupport_history' }));
  });

  it('Bot 恢复边界：详情瞬态失败保留断点，同群有效消息先结算且下轮补回卡片', async () => {
    const bot = newBot({ allowedUsers: [USER, PEER_OPEN_ID] });
    const chatId = 'oc_gap_transient_hydration_retry';
    const cardId = 'om_gap_transient_hydration_card';
    const validId = 'om_gap_transient_hydration_valid';
    const card = listedCardWithoutMentions({
      id: cardId, chatId, at: T0 + HOUR, appId: PEER_APP, openId: PEER_OPEN_ID, botOpenId: bot.openId,
    });
    const detail = net.messageDetails.get(cardId);
    let attempts = 0;
    net.messageDetails.set(cardId, () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary detail 500');
      return { items: [detail] };
    });
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      card,
      row({ id: validId, chatId, at: T0 + HOUR + 1, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual([validId]);
    expect(attempts).toBe(1);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);

    bot.link.lastInboundAt = Date.now();
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();

    expect(attempts).toBeGreaterThan(1);
    expect(turnIds(bot)).toEqual([validId, cardId]);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('Bot 恢复边界：跨群跟随历史续聊也受同话题 BotLoopBreaker 限量且不回发提示', async () => {
    const followedRootMessageId = 'om_gap_cross_chat_loop_dispatch';
    const bot = newBot({
      config: { botLoopBreaker: { enabled: true, limit: 1 } },
      extraHandlers: {
        resolveCrossChatFollowedThread: vi.fn(() => ({
          sourceSessionId: 'sess-gap-loop-source', sourceChatId: 'oc_gap_loop_source', followedChatId: 'oc_gap_cross_loop_task',
          followedRootMessageId, followThreadEpoch: 'epoch-gap-loop', scope: 'chat' as const, anchor: 'oc_gap_loop_source',
        })),
      } as Partial<EventHandlers>,
    });
    const chatId = 'oc_gap_cross_loop_task';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [0, 1].map(index => row({
      id: `om_gap_cross_chat_loop_${index}`, chatId, at: T0 + HOUR + index,
      bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId],
      topic: { rootId: followedRootMessageId, threadId: 'omt_gap_cross_chat_loop' },
    })));
    const outboundBefore = net.outbound.mock.calls.length;
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_cross_chat_loop_0']);
    expect(bot.turns[0]!.ctx.crossChatThreadFollowUp).toBeDefined();
    expect(net.outbound).toHaveBeenCalledTimes(outboundBefore);
  });

  it('autoStart 的陌生 Bot 历史话题种子不建轮次，也不发历史授权卡', async () => {
    const bot = newBot({ config: { autoStartOnNewTopic: true } });
    const chatId = 'oc_gap_auto_start_stranger';
    net.chatModes.set(chatId, 'topic');
    await recover(bot, chatId, [row({
      id: 'om_gap_auto_start_stranger', chatId, at: T0 + HOUR,
      bot: 'cli_gap_auto_start_stranger', botOpenId: 'ou_gap_auto_start_stranger',
    })]);

    expect(turnIds(bot)).toEqual([]);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('autoStart 不为缺 mentions 的陌生 Bot 卡片额外拉详情', async () => {
    const bot = newBot({ config: { autoStartOnNewTopic: true } });
    const chatId = 'oc_gap_auto_start_card_stranger';
    net.chatModes.set(chatId, 'topic');
    await recover(bot, chatId, [row({
      id: 'om_gap_auto_start_card_stranger', chatId, at: T0 + HOUR, msgType: 'interactive',
      bot: 'cli_gap_auto_start_card_stranger', botOpenId: 'ou_gap_auto_start_card_stranger',
    })]);

    expect(net.detailCalls).toEqual([]);
    expect(turnIds(bot)).toEqual([]);
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('平台机器人大厅里即使是已授权同行 Bot 的显式 @ 也不补派', async () => {
    const bot = newBot({ allowedUsers: [USER, PEER_OPEN_ID] });
    const chatId = 'oc_gap_bot_platform_hall';
    applyPlatformTeamSync(config.session.dataDir, { rev: 'gap-hall-test', teams: [{
      teamId: 'gap-hall-team', teamName: 'Gap hall test', groupChatIds: [chatId], bots: [], memberUnionIds: [],
    }] });
    cleanups.push(() => {
      rmSync(join(config.session.dataDir, 'platform-team-sync.json'), { force: true });
      rmSync(join(config.session.dataDir, 'team-groups.json'), { force: true });
    });
    await recover(bot, chatId, [
      row({ id: 'om_gap_bot_platform_hall', chatId, at: T0 + HOUR, bot: PEER_APP, botOpenId: PEER_OPEN_ID, mentions: [bot.openId] }),
    ]);

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 0, skipped: { 'bot-sender': 1 } });
  });
});

/** 启动 runtime 并在 T0 连上。 */
async function online(bot: Bot) {
  const runtime = start(bot);
  bot.link.lastInboundAt = T0;
  lifecycle(bot).onReady();
  await drain();
  return runtime;
}

/** 重连但只推进一点时间，让补收停在在途的请求上。 */
async function reconnectPartly(bot: Bot, at: number): Promise<void> {
  vi.setSystemTime(at);
  bot.link.lastInboundAt = at;
  lifecycle(bot).onReconnected();
  await drain(5);
}

describe('断线、重试、关闭与在途补收交叠', () => {
  it('补收被下一次断线打断时 union 查询在途：迟到的结果不派发、不记已补完，第二段断线的新消息照常补上', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_union_inflight';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    const first = row({ id: 'om_gap_first', chatId, at: T0 + HOUR, mentions: [bot.openId] });
    net.history.set(chatId, [first]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);
    expect(net.unionLookup).toHaveBeenCalledTimes(1);

    disconnect(bot, T0 + 7 * HOUR, T0 + 7 * HOUR + 10 * MIN);
    net.history.set(chatId, [first, row({ id: 'om_gap_second', chatId, at: T0 + 7 * HOUR + 20 * MIN, mentions: [bot.openId] })]);
    slowUnion.resolve({ status: 'unavailable' });
    await drain();
    expect(turnIds(bot)).toEqual([]);

    await reconnect(bot, T0 + 8 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_first', 'om_gap_second']);
  });

  it('一个群失败使整遍失败后，在途的群不记已补完；随后断线再连时重扫它', async () => {
    const bot = newBot();
    net.chats.set(bot.appId, [{ chatId: 'oc_gap_slow' }, { chatId: 'oc_gap_bad' }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    const slow1 = row({ id: 'om_gap_slow_1', chatId: 'oc_gap_slow', at: T0 + HOUR, mentions: [bot.openId] });
    net.history.set('oc_gap_slow', [slow1]);
    net.historyFailure.set('oc_gap_bad', new Error('ETIMEDOUT'));
    const slowPage = deferred();
    net.historyGate.set('oc_gap_slow', slowPage.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);

    disconnect(bot, T0 + 7 * HOUR, T0 + 7 * HOUR + 10_000);
    slowPage.resolve();
    net.historyGate.delete('oc_gap_slow');
    await drain();
    net.history.set('oc_gap_slow', [slow1, row({ id: 'om_gap_slow_2', chatId: 'oc_gap_slow', at: T0 + 7 * HOUR + 20 * MIN, mentions: [bot.openId] })]);
    net.historyFailure.clear();

    const callsBefore = net.historyCalls.length;
    await reconnect(bot, T0 + 8 * HOUR);
    expect(net.historyCalls.slice(callsBefore).map(call => call.chatId)).toContain('oc_gap_slow');
    expect(turnIds(bot)).toEqual(['om_gap_slow_1', 'om_gap_slow_2']);
  });

  it('一个群马上失败：其余群照样扫完，整遍仍按失败保留断点', async () => {
    const bot = newBot();
    const slow = ['oc_gap_s1', 'oc_gap_s2', 'oc_gap_s3', 'oc_gap_s4', 'oc_gap_s5'];
    const tail = ['oc_gap_tail1', 'oc_gap_tail2'];
    net.chats.set(bot.appId, ['oc_gap_bad', ...slow, ...tail].map(chatId => ({ chatId })));
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.historyFailure.set('oc_gap_bad', new Error('ETIMEDOUT'));
    const gate = deferred();
    for (const chatId of slow) net.historyGate.set(chatId, gate.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);

    gate.resolve();
    for (const chatId of slow) net.historyGate.delete(chatId);
    await drain();
    expect(net.historyCalls.map(call => call.chatId).sort()).toEqual(['oc_gap_bad', ...slow, ...tail].sort());
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);
  });

  it('关闭时 union 查询在途：关闭之后不交给原入口、不写去重认领', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_close';
    net.chats.set(bot.appId, [{ chatId }]);
    const runtime = await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_close', chatId, at: T0 + HOUR, mentions: [bot.openId] })]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);

    runtime.close();
    slowUnion.resolve({ status: 'unavailable' });
    await drain();
    expect(hasClaimedMessage(bot.appId, 'om_gap_close')).toBe(false);
    expect(turnIds(bot)).toEqual([]);
  });

  it('补收分类之后、派发之前同一消息的实时推送先到：只处理一次', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_race';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_race', chatId, at: T0 + HOUR, mentions: [bot.openId] })]);
    const slowUnion = deferred<any>();
    net.unionLookup.mockImplementationOnce(() => slowUnion.promise);
    await reconnectPartly(bot, T0 + 7 * HOUR);
    await receive(bot, wsEvent({ id: 'om_gap_race', chatId, at: T0 + HOUR, mentions: [bot.openId] }));
    await drain();
    slowUnion.resolve({ status: 'unavailable' });
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_race']);
  });

  it('重试持续 6 小时后才成功：窗口左端按当时时间重新封顶，超过 24 小时的消息不派发', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_long_retry';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_aged_out', chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_still_in', chatId, at: T0 + 10 * HOUR, mentions: [bot.openId] }),
    ]);
    net.historyFailure.set(chatId, new Error('Lark API 500'));
    await reconnect(bot, T0 + 20 * HOUR);
    for (let hour = 0; hour < 6; hour++) {
      bot.link.lastInboundAt = Date.now();
      await vi.advanceTimersByTimeAsync(HOUR);
    }
    net.historyFailure.clear();
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();
    expect(Date.now() - (T0 + HOUR)).toBeGreaterThan(INGRESS_GAP_MAX_WINDOW_MS);
    expect(turnIds(bot)).toEqual(['om_gap_still_in']);
    expect(checkpoint(bot).lastScan).toMatchObject({ capped: true });
  });

  it('首遍窗口即携带 liveSince：长重试越过 8h 去重 TTL 后，重连瞬间已实时处理的边界消息不重复派发', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_livesince_retry';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    await drain();
    disconnect(bot, T0 + 30_000);

    const t1 = T0 + 7 * HOUR;
    const edgeAt = t1 - 30_000;
    net.history.set(chatId, [row({ id: 'om_gap_ls_edge', chatId, at: edgeAt, mentions: [bot.openId] })]);
    // 历史持续失败：首遍与后续 60s 重试都不成，直到认领 TTL 过期。
    net.historyFailure.set(chatId, new Error('socket hang up'));
    await reconnectPartly(bot, t1);

    // 重连瞬间这条边界消息已被实时入口处理一次并认领。
    await receive(bot, wsEvent({ id: 'om_gap_ls_edge', chatId, at: edgeAt, mentions: [bot.openId] }));
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_ls_edge']);

    for (let hour = 0; hour < 9; hour++) {
      await vi.advanceTimersByTimeAsync(HOUR);
      await drain(10);
    }
    // 模拟旧版证据在上限淘汰后已无法回收；liveSince 仍须独立挡住未知右边缘。
    rmSync(join(config.session.dataDir, 'dedup', `seen-messages-${bot.appId}.json`), { force: true });
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.historyFailure.clear();
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_ls_edge']);
    // 右边缘、且去重已无法确认：按未知跳过，而不是再派发。
    expect(checkpoint(bot).lastScan?.skipped).toMatchObject({ 'dedup-expired': 1 });
    expect(checkpoint(bot).lastScan?.handedToEntry).toBe(0);
  });

  it('单群超过扫描上限：不派发不完整片段、不记已补完，重试后仍保留断点', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_scan_limit';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, Array.from({ length: 505 }, (_, index) => row({
      id: `om_gap_limit_${index}`,
      chatId,
      at: T0 + HOUR + index * 1_000,
      text: index < 5 ? '最老缺口里的问题' : index === 504 ? '最新问题' : '闲聊',
      mentions: index < 5 || index === 504 ? [bot.openId] : [],
    })));

    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);
    expect(net.historyCalls.filter(call => call.chatId === chatId)).toHaveLength(1);

    // 截断群不能进入 doneChats，否则第二遍会把它跳过后误清断点。
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();
    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);
    expect(net.historyCalls.filter(call => call.chatId === chatId)).toHaveLength(2);
  });

  it('60 秒重试到点前断开再重连：不会并发跑两遍，消息只处理一次', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_retry_overlap';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_retry_overlap', chatId, at: T0 + HOUR, mentions: [bot.openId] })]);
    net.historyFailure.set(chatId, new Error('ETIMEDOUT'));
    await reconnect(bot, T0 + 7 * HOUR);
    net.historyFailure.clear();
    await vi.advanceTimersByTimeAsync(59_000);
    disconnect(bot, Date.now(), Date.now() + 1_000);
    await reconnect(bot, Date.now() + 1_000);
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_retry_overlap']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('native 分身会话由 user-token poller 补收，启动 backfill 不发 Bot 身份历史请求', async () => {
    const nativeGroup = 'oc_gap_native_group';
    const nativeP2p = 'oc_gap_native_p2p';
    const ordinary = 'oc_gap_native_control';
    const bot = newBot({
      extraHandlers: {
        listKnownP2pChats: () => [nativeP2p],
        excludedIngressGapChatIds: () => new Set([nativeGroup, nativeP2p]),
      },
    });
    net.chats.set(bot.appId, [{ chatId: nativeGroup }, { chatId: ordinary }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(nativeGroup, [row({ id: 'om_gap_native_group', chatId: nativeGroup, at: T0 + HOUR, mentions: [bot.openId] })]);
    net.history.set(nativeP2p, [{ ...row({ id: 'om_gap_native_p2p', chatId: nativeP2p, at: T0 + HOUR }), chat_type: 'p2p' }]);
    net.history.set(ordinary, [row({ id: 'om_gap_native_control', chatId: ordinary, at: T0 + HOUR, mentions: [bot.openId] })]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_native_control']);
    expect(net.historyCalls.some(call => call.chatId === nativeGroup || call.chatId === nativeP2p)).toBe(false);
  });

  it('Bot 断线时进群：轮询已经接单的消息不再补收，只是读过的照常补收', async () => {
    const chatId = 'oc_gap_joined_group';
    const bot = newBot();
    Object.assign(bot.handlers, nativeSubstituteIngressGapHandlers(bot.appId, () => []));
    const session = {
      sessionId: 'sess_gap_joined', larkAppId: bot.appId, chatId, chatType: 'group', status: 'active',
      createdAt: new Date(T0).toISOString(),
      replyTargets: { om_gap_answered: { substituteOwnerDelivery: true, substituteOwnerPolicy: { personal: true, transport: 'platform' } } },
    } as any;
    initSessionStore(bot.appId);
    updateSession(session, nativeP2pAdmissionWrite(session, 'om_gap_answered'));
    recordNativeP2pSettlement(bot.appId, chatId, 'om_gap_read_only', config.session.dataDir);
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_answered', chatId, at: T0 + HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_read_only', chatId, at: T0 + HOUR + 1_000, mentions: [bot.openId] }),
      row({ id: 'om_gap_missed', chatId, at: T0 + HOUR + 2_000, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_read_only', 'om_gap_missed']);
  });

  it('Bot 持有话题里的分身补收仍受 30 分钟限制，普通线程路由不受影响', async () => {
    const owner = 'ou_gap_owner_old_owned';
    const chatId = 'oc_gap_old_owned';
    const bot = newBot({ extraHandlers: {
      isSessionOwner: (anchor: string) => anchor === 'om_gap_old_root',
    } });
    mergeGlobalConfig({ personalSubstitute: {
      enabled: true, targetBotAppId: bot.appId, transport: 'platform', targets: [{ openId: owner }],
      enableGroup: true, triggerPrefixes: ['/ai'],
    } });
    cleanups.push(() => mergeGlobalConfig({ personalSubstitute: null }));
    await online(bot);
    net.chats.set(bot.appId, [{ chatId }]);
    net.chatInfo.set(chatId, { userCount: 1, botCount: 1 });
    disconnect(bot, T0 + 30_000);
    const topic = { rootId: 'om_gap_old_root', threadId: 'omt_gap_old' };
    net.history.set(chatId, [
      row({ id: 'om_gap_old_top', chatId, at: T0 + 20 * MIN, mentions: [owner], text: '/ai 顶层旧问题' }),
      row({ id: 'om_gap_old_topic', chatId, at: T0 + 20 * MIN + 1_000, mentions: [owner], text: '/ai 话题旧问题', topic }),
      row({ id: 'om_gap_combined_old', chatId, at: T0 + 20 * MIN + 2_000, mentions: [bot.openId, owner], text: '/ai 双提及旧问题', topic }),
      row({ id: 'om_gap_old_direct', chatId, at: T0 + 20 * MIN + 3_000, mentions: [bot.openId], text: '普通 @Bot 续聊', topic }),
      row({ id: 'om_gap_old_follow_up', chatId, at: T0 + 20 * MIN + 4_000, text: '免 @ 续聊', topic }),
      row({ id: 'om_gap_recent_anchor', chatId, at: T0 + 50 * MIN, mentions: [owner], text: '/ai 近期对照' }),
    ]);
    await reconnect(bot, T0 + HOUR);
    await vi.waitFor(() => expect(turnIds(bot)).toContain('om_gap_recent_anchor'));
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_old_direct', 'om_gap_old_follow_up', 'om_gap_recent_anchor']);
  });

  it.each([
    ['插件收件', { inboundTransport: 'auto', requireMention: false }, '/ai 问本 bot 的'],
    ['机主带前缀', {}, '/ai 问本 bot 的 @_user_1'],
    ['插件也在收件，机主带前缀', { transport: 'plugin' }, '/ai 问本 bot 的 @_user_1'],
    ['机主口令', { ownerBangChats: ['all-internal'] }, '! 问本 bot 的'],
    ['同事的免 @ 免前缀', { targets: [{ openId: 'ou_gap_twin_owner' }], requireMention: false, triggerPrefixes: [] }, '问本 bot 的'],
  ])('只 @ 本 bot 的提问按普通会话回答，不受 30 分钟限制（%s）', async (_name, patch, text) => {
    const chatId = 'oc_gap_twin_direct';
    const bot = newBot();
    mergeGlobalConfig({ personalSubstitute: {
      enabled: true, targetBotAppId: bot.appId, transport: 'platform', targets: [{ openId: USER }],
      enableGroup: true, triggerPrefixes: ['/ai'], ...patch,
    } as any });
    cleanups.push(() => mergeGlobalConfig({ personalSubstitute: null }));
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_direct_old', chatId, at: T0 + 10 * MIN, mentions: [bot.openId], text }),
    ]);
    await reconnect(bot, T0 + HOUR);
    await vi.waitFor(() => expect(turnIds(bot)).toEqual(['om_gap_direct_old']));
    expect(bot.turns[0]!.ctx.substituteTrigger).toBeUndefined();
  });

  it.each([
    ['由插件收件', { inboundTransport: 'plugin' }, ['/ai 不用 @', '/ai 问 @_user_1']],
    ['自动选择收件', { inboundTransport: 'auto' }, ['/ai 不用 @', '/ai 问 @_user_1']],
    ['插件也在收件', { transport: 'plugin' }, ['/ai 不用 @']],
  ])('插件会回答的分身提问不补收，同一话题里也不当普通消息接着答（%s）', async (_name, patch, texts) => {
    const owner = 'ou_gap_plugin_owner';
    const chatId = 'oc_gap_twin_plugin';
    const bot = newBot({ allowedUsers: [USER, owner] });
    mergeGlobalConfig({ personalSubstitute: {
      enabled: true, targetBotAppId: bot.appId, transport: 'platform', targets: [{ openId: owner }],
      enableGroup: true, triggerPrefixes: ['/ai'], ...patch,
    } as any });
    cleanups.push(() => mergeGlobalConfig({ personalSubstitute: null }));
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    const topic = { rootId: 'om_gap_plugin_root', threadId: 'omt_gap_plugin' };
    net.history.set(chatId, [
      row({ id: 'om_gap_plugin_bot', chatId, at: T0 + 20 * MIN, mentions: [bot.openId], text: '问 Bot 的', topic }),
      ...texts.flatMap((text, index) => [
        row({ id: `om_gap_plugin_${index}`, chatId, at: T0 + (21 + index) * MIN, sender: owner, mentions: text.includes('@_user_1') ? [owner] : [], text }),
        row({ id: `om_gap_plugin_topic_${index}`, chatId, at: T0 + (24 + index) * MIN, sender: owner, mentions: text.includes('@_user_1') ? [owner] : [], text, topic }),
      ]),
    ]);
    await reconnect(bot, T0 + 30 * MIN);
    await vi.waitFor(() => expect(turnIds(bot)).toEqual(['om_gap_plugin_bot']));
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { 'substitute-elsewhere': texts.length * 2 } });
  });

  it('插件也在收件、不要求 @ 时，@ 了本 bot 的提问仍然补收', async () => {
    const chatId = 'oc_gap_twin_plugin_bot';
    const bot = newBot();
    mergeGlobalConfig({ personalSubstitute: {
      enabled: true, targetBotAppId: bot.appId, transport: 'plugin', targets: [{ openId: USER }],
      enableGroup: true, triggerPrefixes: ['/ai'], requireMention: false,
    } });
    cleanups.push(() => mergeGlobalConfig({ personalSubstitute: null }));
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_plugin_to_bot', chatId, at: T0 + 10 * MIN, mentions: [bot.openId], text: '/ai 问本 bot 的' }),
    ]);
    await reconnect(bot, T0 + 20 * MIN);
    await vi.waitFor(() => expect(turnIds(bot)).toEqual(['om_gap_plugin_to_bot']));
  });

  it('断线期间 @机主 问 AI 分身的消息也补收，只补 30 分钟内的，断线前答过的不重复', async () => {
    const owner = 'ou_gap_owner';
    const chatId = 'oc_gap_twin_group';
    const bot = newBot({ allowedUsers: [USER, owner] });
    mergeGlobalConfig({ personalSubstitute: {
      enabled: true, targetBotAppId: bot.appId, transport: 'platform', targets: [{ openId: owner }],
      enableGroup: true, triggerPrefixes: ['/ai'],
    } });
    cleanups.push(() => mergeGlobalConfig({ personalSubstitute: null }));
    await online(bot);
    const answered = { id: 'om_gap_twin_live', chatId, at: T0 + 20_000, mentions: [owner], text: '/ai 断线前问的' };
    const topic = { rootId: 'om_gap_twin_root', threadId: 'omt_gap_twin' };
    await receive(bot, wsEvent(answered));
    await vi.waitFor(() => expect(turnIds(bot)).toEqual(['om_gap_twin_live']));
    net.chats.set(bot.appId, [{ chatId }]);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row(answered),
      row({ id: 'om_gap_twin', chatId, at: T0 + 5 * MIN, mentions: [owner], text: '/ai 断线时问的' }),
      row({ id: 'om_gap_twin_topic', chatId, at: T0 + 6 * MIN, mentions: [owner], text: '/ai 话题里问的', topic }),
      row({ id: 'om_gap_twin_chat', chatId, at: T0 + 7 * MIN, mentions: [owner], text: '只是 @ 机主聊天' }),
      row({ id: 'om_gap_twin_plain', chatId, at: T0 + 8 * MIN, text: '/ai 没有 @ 机主' }),
      row({ id: 'om_gap_twin_owner', chatId, at: T0 + 9 * MIN, sender: owner, text: '/ai 机主自己问的，不用 @' }),
    ]);
    await reconnect(bot, T0 + 10 * MIN);
    await vi.waitFor(() => expect(turnIds(bot))
      .toEqual(['om_gap_twin_live', 'om_gap_twin', 'om_gap_twin_topic', 'om_gap_twin_owner']));
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 3, skipped: { 'not-mentioned': 2, deduped: 1 } });

    disconnect(bot, T0 + 11 * MIN);
    net.history.set(chatId, [
      row({ id: 'om_gap_twin_old', chatId, at: T0 + 20 * MIN, mentions: [owner], text: '/ai 太久以前问的' }),
      row({ id: 'om_gap_twin_recent', chatId, at: T0 + 50 * MIN, mentions: [owner], text: '/ai 刚才问的' }),
    ]);
    await reconnect(bot, T0 + HOUR);
    await vi.waitFor(() => expect(turnIds(bot).slice(4)).toEqual(['om_gap_twin_recent']));
    expect(bot.turns.every(turn => turn.ctx.substituteTrigger?.personalSubstitute)).toBe(true);
  });

  it('会话库暂时读不到时私聊没覆盖：断点保留，恢复后重试补上私聊', async () => {
    let sessionsLocked = true;
    const p2p = 'oc_gap_p2p';
    const bot = newBot({
      extraHandlers: {
        listKnownP2pChats: () => {
          if (sessionsLocked) throw new Error('database is locked');
          return [p2p];
        },
      },
    });
    net.chats.set(bot.appId, []);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(p2p, [{ ...row({ id: 'om_gap_p2p', chatId: p2p, at: T0 + HOUR, text: '在吗' }), chat_type: 'p2p' }]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(checkpoint(bot).outageFrom).toBe(T0 + 30_000);
    expect(turnIds(bot)).toEqual([]);

    sessionsLocked = false;
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_p2p']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
    expect(checkpoint(bot).lastScan).toMatchObject({ p2pCoverage: 'known-sessions' });
  });
});

describe('人工干预与断点异常', () => {
  it('旧版证据完整时，我方关闭到旧版首个认领之间的死区仍可补收', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_foreign_dead_zone';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();
    expect(checkpoint(bot)).toMatchObject({ outageFrom: T0, aliveAt: T0 + HOUR });

    // 01:00 关闭后直到 07:00 都没有版本运行；02:00 的消息不可能被实时认领。
    // 首个旧版认领距我方 aliveAt 不到 8h，旧版运行期间还没来得及裁掉任何认领。
    restartProcess();
    vi.setSystemTime(T0 + 7 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_foreign_late');
    // 模拟尚未写新 sidecar 的旧版本：只留下原始平铺认领文件。
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_unclaimed_dark', chatId, at: T0 + 2 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_foreign_late', chatId, at: T0 + 7 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 11 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_unclaimed_dark']);
  });

  it('旧版证据可能已提前裁剪时不派发未知消息，保留断点而不是静默清除', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_foreign_unknown';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();

    // 距 aliveAt 已超过 8h：旧版可能在 10:00 前裁掉过其它认领，原始 JSON 不能证明完整覆盖。
    restartProcess();
    vi.setSystemTime(T0 + 10 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_foreign_late_only');
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_unknown_before_foreign', chatId, at: T0 + 2 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_foreign_late_only', chatId, at: T0 + 10 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 11 * HOUR);
    const ambiguous = start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);

    // sidecar 已回收 late 后，下一次启动不能忘记原始 legacy 证据曾经不完整。
    ambiguous.close();
    restartProcess();
    vi.setSystemTime(T0 + 12 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();
    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);
  });

  it('旧版 preflight 裁掉全部投递认领后，仍识别模糊活动且不重放未知消息', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_preflight_pruned';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();

    restartProcess();
    vi.setSystemTime(T0 + 10 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_preflight_handled');
    vi.setSystemTime(T0 + 19 * HOUR);
    markListenerPreflightPending(bot.appId, 'om_gap_preflight_probe');
    // 模拟旧版：19:00 的 preflight 写入已裁掉 10:00 的过期投递认领，且没有 sidecar。
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_preflight_safe', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_gap_preflight_handled', chatId, at: T0 + 10 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_preflight_recent_unknown', chatId, at: T0 + 19 * HOUR + 30 * MIN, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 20 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_preflight_safe']);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);
  });

  it('无既有断点的回滚证据模糊时，也不重放或清掉新规划的断点', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_no_outage_legacy';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    vi.setSystemTime(T0 + HOUR);
    first.close();

    restartProcess();
    vi.setSystemTime(T0 + 10 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_no_outage_handled');
    vi.setSystemTime(T0 + 19 * HOUR);
    markListenerPreflightPending(bot.appId, 'om_gap_no_outage_probe');
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_no_outage_safe', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_gap_no_outage_handled', chatId, at: T0 + 10 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 20 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_no_outage_safe']);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);
  });

  it('旧版平铺 JSON 已空时用文件 mtime 识别模糊活动，不静默清断点', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_empty_legacy_mtime';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();

    restartProcess();
    vi.setSystemTime(T0 + 10 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_empty_legacy_handled');
    const seenFile = join(config.session.dataDir, 'dedup', `seen-messages-${bot.appId}.json`);
    vi.setSystemTime(T0 + 19 * HOUR);
    writeFileSync(seenFile, '{}');
    utimesSync(seenFile, new Date(T0 + 19 * HOUR), new Date(T0 + 19 * HOUR));
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_empty_legacy_safe', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_gap_empty_legacy_handled', chatId, at: T0 + 10 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 20 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_empty_legacy_safe']);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);
  });

  it('旧版本认领超过 8h 后仍从原始 JSON 回收 24h 证据，合并首条不重复派发', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_expired_foreign';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();

    restartProcess();
    vi.setSystemTime(T0 + 7 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_old_merged_first');
    claimMessageOnce(bot.appId, 'om_gap_old_merged_second');
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });
    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_old_merged_first', chatId, at: T0 + 7 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_old_merged_second', chatId, at: T0 + 7 * HOUR + 1, mentions: [bot.openId] }),
      row({ id: 'om_gap_old_answer', chatId, at: T0 + 7 * HOUR + 2, bot: bot.appId, parentId: 'om_gap_old_merged_second' }),
    ]);
    vi.setSystemTime(T0 + 20 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).lastScan?.skipped).toMatchObject({ deduped: 1, 'already-replied': 1 });
  });

  it('补收没跑完就回退旧版本、旧版本收过消息后再切回：原断线窗口里的 @ 仍补上', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_rollback_mid';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_lost_in_outage', chatId, at: T0 + HOUR, mentions: [bot.openId] })]);
    net.historyFailure.set(chatId, new Error('ETIMEDOUT'));
    await reconnect(bot, T0 + 7 * HOUR);
    vi.setSystemTime(T0 + 7 * HOUR + MIN);
    first.close();
    expect(checkpoint(bot).outageFrom).toBe(T0);

    restartProcess();
    vi.setSystemTime(T0 + 8 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_old_version_live');

    restartProcess();
    net.historyFailure.clear();
    vi.setSystemTime(T0 + 9 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_lost_in_outage']);
  });

  it('旧版长回滚已裁剪过期认领：不重复派发，模糊断点保持未补齐', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_rollback_long';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    vi.setSystemTime(T0 + HOUR);
    first.close();
    expect(checkpoint(bot)).toMatchObject({ outageFrom: T0, aliveAt: T0 + HOUR });

    restartProcess();
    vi.setSystemTime(T0 + 2 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_old_early');
    vi.setSystemTime(T0 + 19 * HOUR);
    claimMessageOnce(bot.appId, 'om_gap_old_late');
    // 旧版在 19:00 已把 02:00 的过期认领裁掉；sidecar 不存在时无法还原它。
    rmSync(join(config.session.dataDir, 'dedup', `seen-message-evidence-${bot.appId}.ndjson`), { force: true });

    restartProcess();
    net.history.set(chatId, [
      row({ id: 'om_gap_lost_before_rollback', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_gap_old_early', chatId, at: T0 + 2 * HOUR, mentions: [bot.openId] }),
      row({ id: 'om_gap_old_late', chatId, at: T0 + 19 * HOUR, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 20 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_lost_before_rollback']);
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(checkpoint(bot).legacyEvidenceIncomplete).toBe(true);
  });

  it('运行中最后收帧时间跳到未来又回落：断点跟着回落，之后停机 7 小时再启动照常补收', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_clock_jump';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = await online(bot);
    bot.link.lastInboundAt = T0 + 48 * HOUR;
    await vi.advanceTimersByTimeAsync(30_000);
    bot.link.lastInboundAt = T0 + 50_000;
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(T0 + 2 * MIN);
    first.close();
    expect(checkpoint(bot).healthyAt).toBe(T0 + 50_000);

    restartProcess();
    net.history.set(chatId, [row({ id: 'om_gap_after_jump', chatId, at: T0 + 3 * HOUR, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 7 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_after_jump']);
  });

  it('断点里出现未来时间（如时钟回拨后）：本次启动按损坏处理、不补收不派发，之后停机 7 小时再启动照常补收', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_future';
    net.chats.set(bot.appId, [{ chatId }]);
    mkdirSync(join(config.session.dataDir, 'dedup'), { recursive: true });
    // 未补齐的断线起点在过去，但「之后连上过」记在两天后：信了它，就分不清哪些已经实时处理过。
    writeFileSync(checkpointFile(bot), JSON.stringify({
      healthyAt: T0 - 5 * HOUR, aliveAt: T0 + 48 * HOUR, outageFrom: T0 - 5 * HOUR, liveSince: T0 + 47 * HOUR,
    }));
    net.history.set(chatId, [row({ id: 'om_gap_unknown_state', chatId, at: T0 - 4 * HOUR, mentions: [bot.openId] })]);
    const first = await online(bot);
    expect(net.historyCalls).toEqual([]);
    expect(turnIds(bot)).toEqual([]);
    vi.setSystemTime(T0 + 10_000);
    first.close();

    restartProcess();
    net.history.set(chatId, [row({ id: 'om_gap_after_future', chatId, at: T0 + 3 * HOUR, mentions: [bot.openId] })]);
    vi.setSystemTime(T0 + 7 * HOUR);
    start(bot);
    bot.link.lastInboundAt = Date.now();
    lifecycle(bot).onReady();
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_after_future']);
  });

  it('断点文件损坏：本次启动不补收、不派发，原文件改名留存', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_corrupt';
    net.chats.set(bot.appId, [{ chatId }]);
    mkdirSync(join(config.session.dataDir, 'dedup'), { recursive: true });
    const broken = '{"outageFrom": "yesterday"';
    writeFileSync(checkpointFile(bot), broken);
    net.history.set(chatId, [row({ id: 'om_gap_corrupt', chatId, at: T0 - HOUR, mentions: [bot.openId] })]);
    await online(bot);
    expect(net.historyCalls).toEqual([]);
    expect(turnIds(bot)).toEqual([]);
    const kept = readdirSync(join(config.session.dataDir, 'dedup')).filter(name => name.startsWith(`ingress-gap-${bot.appId}.json.corrupt-`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(config.session.dataDir, 'dedup', kept[0]!), 'utf-8')).toBe(broken);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });
});

describe('补收消息的判定口径', () => {
  it('补收事件绕过 Super-Agent 接管，普通延迟提示路径保留原 createdAt', async () => {
    const tryHandleInbound = vi.fn(async () => ({ handled: true, outcome: 'router_converged' }));
    const markAdmitted = vi.fn();
    const fn = daemonFunction('tryDispatchSuperAgentInbound', {
      activeSuperAgentService: { tryHandleInbound },
      formatAttachmentsHint: vi.fn(),
      downloadResources: vi.fn(),
      resolveAssistantSpawn: vi.fn(),
      markIngressAdmitted: markAdmitted,
      logger: { warn: vi.fn() },
    });
    const input = {
      larkAppId: 'app_gap_superagent', chatId: 'oc_gap_superagent', chatType: 'group', scope: 'chat',
      messageId: 'om_gap_superagent', text: '七小时前的问题', senderOpenId: USER, resources: [],
    };
    const createdAt = T0 + HOUR;

    const recoveredHandled = await fn({ ingressGapDelivery: { createdAt } }, input);
    expect(recoveredHandled).toBe(false);
    expect(tryHandleInbound).not.toHaveBeenCalled();
    expect(markAdmitted).not.toHaveBeenCalled();
    const delayedPrompt = ingressGapApplicationContext({ createdAt });
    expect(delayedPrompt).toContain('[延迟送达]');
    expect(delayedPrompt).toContain(new Date(createdAt).toLocaleString('zh-CN', { hour12: false }));

    // 非补收的实时消息仍按 #5031 正常分流，不能误伤新功能。
    const liveHandled = await fn({}, input);
    expect(liveHandled).toBe(true);
    expect(tryHandleInbound).toHaveBeenCalledTimes(1);
    expect(markAdmitted).toHaveBeenCalledTimes(1);
  });

  it('断线中途短暂连上时实时处理过的消息，最终补收时去重已过期：不再派发', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_flap_live';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0, T0 + 30_000);
    net.historyFailure.set(chatId, new Error('socket hang up'));
    await reconnect(bot, T0 + HOUR);
    vi.setSystemTime(T0 + HOUR + MIN);
    await receive(bot, wsEvent({ id: 'om_gap_live_a', chatId, at: T0 + HOUR + MIN, mentions: [bot.openId], text: '先看下 A' }));
    await receive(bot, wsEvent({ id: 'om_gap_live_b', chatId, at: T0 + HOUR + MIN + 1_000, mentions: [bot.openId], text: '顺便 B' }));
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_live_a', 'om_gap_live_b']);
    disconnect(bot, T0 + HOUR + 5 * MIN, T0 + HOUR + 6 * MIN);

    net.historyFailure.clear();
    net.history.set(chatId, [
      row({ id: 'om_gap_live_a', chatId, at: T0 + HOUR + MIN, mentions: [bot.openId], text: '先看下 A' }),
      row({ id: 'om_gap_live_b', chatId, at: T0 + HOUR + MIN + 1_000, mentions: [bot.openId], text: '顺便 B' }),
      // 连发被并进同一轮时，回复只挂在最后一条上。
      row({ id: 'om_gap_live_answer', chatId, at: T0 + HOUR + 3 * MIN, bot: bot.appId, parentId: 'om_gap_live_b' }),
      row({ id: 'om_gap_dark', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
    ]);
    await reconnect(bot, T0 + 10 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_live_a', 'om_gap_live_b', 'om_gap_dark']);
    expect(checkpoint(bot).lastScan?.skipped).toMatchObject({ deduped: 1, 'already-replied': 1 });
  });

  it('断线期间新建的输入捕获绑定，不把补收回来的旧消息当成它的回答', async () => {
    const { createInputCaptureRuntime } = await import('../src/core/plugins/input-capture/runtime.js');
    const { createInputCaptureStore } = await import('../src/core/plugins/input-capture/store.js');
    const { captureInboundText } = await import('../src/im/lark/input-capture.js');
    const delivered: any[] = [];
    const chatId = 'oc_gap_capture';
    const root = 'om_gap_capture_root';
    let appId = '';
    let capture: ReturnType<typeof createInputCaptureRuntime> | undefined;
    const bot = newBot({ extraHandlers: { captureHumanInput: (data: any) => captureInboundText(data, capture!, () => false) } });
    appId = bot.appId;
    capture = createInputCaptureRuntime({
      larkAppId: appId,
      store: createInputCaptureStore(config.session.dataDir, appId),
      session: id => (id === 'sess_gap_capture'
        ? { sessionId: 'sess_gap_capture', larkAppId: appId, chatId, anchor: root, ownerOpenId: USER, active: true, scope: 'thread', chatType: 'group' } as any
        : undefined),
      pluginEnabled: () => true,
      canTalk: () => true,
      deliver: async (_binding, input) => { delivered.push(input); },
    });
    cleanups.push(() => rmSync(join(config.session.dataDir, 'input-capture-v1'), { recursive: true, force: true }));
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_capture_old', chatId, at: T0 + 3 * HOUR, mentions: [bot.openId], text: '可以，删掉吧', parentId: root }),
    ]);
    vi.setSystemTime(T0 + 5 * HOUR);
    const binding = capture.register('sess_gap_capture', { pluginId: 'gap-plugin', requestId: 'confirm-delete', providerRef: 'ref-1' });

    await reconnect(bot, T0 + 7 * HOUR);
    expect(capture.inspect('sess_gap_capture', binding.id)!.inputs).toEqual([]);
    expect(delivered).toEqual([]);
    expect(turnIds(bot)).toEqual(['om_gap_capture_old']);
  });

  it('旧消息需要外部授权时不调用授权钩子、不执行', async () => {
    const authorizeExternalActor = vi.fn(async () => 'pass' as const);
    const bot = newBot({ extraHandlers: { authorizeExternalActor } as any });
    const chatId = 'oc_gap_external_auth';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [row({ id: 'om_gap_external_auth', chatId, at: T0 + HOUR, mentions: [bot.openId] })]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(authorizeExternalActor).not.toHaveBeenCalled();
    expect(turnIds(bot)).toEqual([]);
  });

  it('控制命令的各种写法都不补跑：全角斜杠、多个前导 @、前导换行；正文里的路径照常处理', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_commands';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_cmd_fullwidth', chatId, at: T0 + HOUR, mentions: [bot.openId], text: '／close' }),
      row({ id: 'om_gap_cmd_multi', chatId, at: T0 + HOUR + 1, mentions: [bot.openId, 'ou_other'], text: '/restart' }),
      row({ id: 'om_gap_cmd_newline', chatId, at: T0 + HOUR + 2, mentions: [bot.openId], text: '\n  /t here 帮我看下' }),
      row({ id: 'om_gap_cmd_path', chatId, at: T0 + HOUR + 3, mentions: [bot.openId], text: '路径是 /tmp/x 吗' }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_cmd_path']);
  });

  it('句首路径和未知斜杠正文交给原入口，daemon 与 CLI 透传命令仍不补跑', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_slash_body';
    net.chats.set(bot.appId, [{ chatId }]);
    await online(bot);
    disconnect(bot, T0 + 30_000);
    net.history.set(chatId, [
      row({ id: 'om_gap_tmp', chatId, at: T0 + HOUR, mentions: [bot.openId], text: '/tmp/x 这个目录为什么满了' }),
      row({ id: 'om_gap_data', chatId, at: T0 + HOUR + 1, mentions: [bot.openId], text: '/data00/worktrees/a 看下这个 worktree' }),
      row({ id: 'om_gap_env', chatId, at: T0 + HOUR + 2, mentions: [bot.openId], text: '/usr/bin/env bun run build 这句有错吗' }),
      row({ id: 'om_gap_unknown', chatId, at: T0 + HOUR + 3, mentions: [bot.openId], text: '/not_a_botmux_command 只是讨论这行文本' }),
      row({ id: 'om_gap_daemon', chatId, at: T0 + HOUR + 4, mentions: [bot.openId], text: '/close' }),
      row({ id: 'om_gap_passthrough', chatId, at: T0 + HOUR + 5, mentions: [bot.openId], text: '/compact' }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);
    expect(turnIds(bot)).toEqual(['om_gap_tmp', 'om_gap_data', 'om_gap_env', 'om_gap_unknown']);
  });
});

describe('话题续聊没 @ 的补收', () => {
  const TOPIC = { rootId: 'om_gap_topic_root', threadId: 'omt_gap_topic' };
  const FOREIGN_TOPIC = { rootId: 'om_gap_foreign_root', threadId: 'omt_gap_foreign' };
  const ownsTopic = (anchor: string) => anchor === TOPIC.rootId;

  it('本 bot 持有的话题里没 @ 的续聊：实时照收，断线窗口内补一次，飞书晚到的重推和同窗口第二遍都不重复', async () => {
    const bot = newBot({ extraHandlers: { isSessionOwner: ownsTopic } });
    const chatId = 'oc_gap_solo';
    // 1 人 1 bot 的群，默认 @ 策略：实时入口按单人群放行持有话题里的免 @ 续聊。
    net.chatInfo.set(chatId, { userCount: 1, botCount: 1 });
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    await drain();

    vi.setSystemTime(T0 + 20_000);
    await receive(bot, wsEvent({ id: 'om_gap_topic_live', chatId, at: T0 + 20_000, mentions: [], topic: TOPIC }));
    await drain();
    expect(turnIds(bot)).toEqual(['om_gap_topic_live']);
    disconnect(bot, T0 + 40_000);

    const asked = T0 + 3 * HOUR;
    net.history.set(chatId, [
      row({ id: 'om_gap_topic_followup', chatId, at: asked, topic: TOPIC, text: '接着上面的再查一下' }),
      // 不属于任何会话的话题、顶层闲聊：没 @ 仍跳过。
      row({ id: 'om_gap_foreign_followup', chatId, at: asked + 1_000, topic: FOREIGN_TOPIC, text: '别的话题' }),
      row({ id: 'om_gap_top_chatter', chatId, at: asked + 2_000, text: '顶层闲聊' }),
    ]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual(['om_gap_topic_live', 'om_gap_topic_followup']);
    expect(bot.turns[1]!.kind).toBe('reply');
    expect(bot.turns[1]!.ctx.ingressGapDelivery).toEqual({ createdAt: asked });
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { 'not-mentioned': 2 } });

    // 飞书约 1 小时后的实时重推。
    await receive(bot, wsEvent({ id: 'om_gap_topic_followup', chatId, at: asked, mentions: [], topic: TOPIC }));
    await drain();
    const window = planIngressGapWindow(T0 + 40_000, Date.now())!;
    const again = await recoverIngressGapOnce({
      larkAppId: bot.appId, window, dispatch: data => receive(bot, data), isSessionOwner: ownsTopic,
    });
    await drain();

    expect(turnIds(bot)).toEqual(['om_gap_topic_live', 'om_gap_topic_followup']);
    expect(again.audit.handedToEntry).toBe(0);
    expect(again.audit.skipped).toMatchObject({ deduped: 1, 'not-mentioned': 2 });
  });

  it('只是交回原入口：多人群默认 @ 策略下持有话题里没 @ 的回复实时不收，补收也不收、不发卡', async () => {
    const bot = newBot({ extraHandlers: { isSessionOwner: ownsTopic } });
    const chatId = 'oc_gap_multi';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    await drain();

    vi.setSystemTime(T0 + 20_000);
    await receive(bot, wsEvent({ id: 'om_gap_multi_live', chatId, at: T0 + 20_000, mentions: [], topic: TOPIC }));
    await drain();
    disconnect(bot, T0 + 40_000);
    net.history.set(chatId, [row({ id: 'om_gap_multi_followup', chatId, at: T0 + HOUR, topic: TOPIC })]);
    await reconnect(bot, T0 + 7 * HOUR);

    expect(turnIds(bot)).toEqual([]);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1 });
    expect(net.outbound).not.toHaveBeenCalled();
  });

  it('判定口径：私聊和 @ 本 bot 的群消息不看免 @ 判定，群里没 @ 只在判定为真时交回原入口', () => {
    const window = { since: T0, until: T0 + HOUR, outageFrom: T0, capped: false };
    const event = (id: string, extra: Record<string, unknown> = {}) => ({
      sender: { sender_id: { open_id: USER }, sender_type: 'user' },
      message: {
        message_id: id, chat_id: 'oc_gap_unit', chat_type: 'group', message_type: 'text',
        create_time: String(T0 + 10 * MIN), content: JSON.stringify({ text: '问题' }), mentions: [], ...extra,
      },
    });
    const asked: string[] = [];
    const classify = (events: any[], answer: boolean) => classifyIngressGapMessages({
      larkAppId: 'cli_gap_unit',
      botOpenId: 'ou_gap_unit_bot',
      window,
      events,
      isDeduped: () => false,
      isExecutedSlashCommand: () => false,
      dedupRetainedSince: 0,
      mayContinueWithoutMention: message => { asked.push(message.message_id); return answer; },
    }).map(verdict => [verdict.messageId, verdict.decision]);
    const events = [
      event('om_unit_p2p', { chat_type: 'p2p' }),
      event('om_unit_at', { mentions: [{ key: '@_user_1', id: { open_id: 'ou_gap_unit_bot' }, name: 'bot' }] }),
      event('om_unit_plain'),
    ];

    expect(classify(events, false)).toEqual([
      ['om_unit_p2p', 'dispatch'], ['om_unit_at', 'dispatch'], ['om_unit_plain', 'not-mentioned'],
    ]);
    expect(classify(events, true)).toEqual([
      ['om_unit_p2p', 'dispatch'], ['om_unit_at', 'dispatch'], ['om_unit_plain', 'dispatch'],
    ]);
    expect(asked).toEqual(['om_unit_plain', 'om_unit_plain']);
  });
});

describe('重启后必补扫一遍', () => {
  /** 旧进程在 T0 收到最后一帧、10 秒后退出；2 秒后新进程启动并连上。 */
  const STOPPED = T0 + 10_000;
  const BACK = STOPPED + 2_000;

  function stoppedProcess(bot: Bot) {
    const old = start(bot);
    bot.link.lastInboundAt = T0;
    lifecycle(bot).onReady();
    return () => { vi.setSystemTime(STOPPED); old.close(); restartProcess(); bot.link.lastInboundAt = null; };
  }

  /** 新进程启动并首次连上，不等补扫跑完。 */
  function restart(bot: Bot, at = BACK) {
    vi.setSystemTime(at);
    const runtime = start(bot);
    lifecycle(bot).onReady();
    return runtime;
  }

  it('只停 2 秒也补扫：空档里的消息按实时消息处理一次，飞书重推不重复；之后运行中的短断线不再扫', async () => {
    const bot = newBot();
    const chatId = 'oc_restart_short';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const asked = STOPPED + 1_000;
    net.history.set(chatId, [row({ id: 'om_restart_gap', chatId, at: asked, mentions: [bot.openId] })]);
    restart(bot);
    await drain();

    expect(turnIds(bot)).toEqual(['om_restart_gap']);
    expect(bot.turns[0]!.ctx.ingressGapDelivery).toBeUndefined();
    // 从最后收信的水位往前留 2 分钟，不是回看 24 小时。
    expect(net.historyCalls).toEqual([expect.objectContaining({ chatId, startTimeMs: T0 - 2 * MIN })]);
    expect(checkpoint(bot).outageFrom).toBeUndefined();

    await receive(bot, wsEvent({ id: 'om_restart_gap', chatId, at: asked, mentions: [bot.openId] }));
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_gap']);

    disconnect(bot, BACK + 5 * MIN, BACK + 5 * MIN + 10_000);
    await reconnect(bot, BACK + 6 * MIN);
    expect(net.historyCalls).toHaveLength(1);
  });

  it('旧进程已处理完的、刚认领还没处理完就退出的，都不再派发', async () => {
    let release!: () => void;
    const stuck = new Promise<void>(resolve => { release = resolve; });
    const bot = newBot({ handle: async data => { if (data.message.message_id === 'om_restart_inflight') await stuck; } });
    const chatId = 'oc_restart_claimed';
    net.chats.set(bot.appId, [{ chatId }]);
    const stop = stoppedProcess(bot);
    const done = { id: 'om_restart_done', chatId, at: T0 + 1_000, mentions: [bot.openId] };
    const inflight = { id: 'om_restart_inflight', chatId, at: T0 + 5_000, mentions: [bot.openId] };
    await receive(bot, wsEvent(done));
    await drain();
    await receive(bot, wsEvent(inflight));
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_done', 'om_restart_inflight']);
    stop();

    net.history.set(chatId, [row(done), row(inflight), row({ id: 'om_restart_new', chatId, at: STOPPED + 500, mentions: [bot.openId] })]);
    restart(bot);
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_done', 'om_restart_inflight', 'om_restart_new']);
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { deduped: 2 } });
    release();
  });

  it('补扫还在读历史时飞书重推先到、且正在处理中：不派第二次', async () => {
    let release!: () => void;
    const busy = new Promise<void>(resolve => { release = resolve; });
    const bot = newBot({ handle: () => busy });
    const chatId = 'oc_restart_race';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const gate = deferred();
    net.historyGate.set(chatId, gate.promise);
    const message = { id: 'om_restart_race', chatId, at: STOPPED + 1_000, mentions: [bot.openId] };
    net.history.set(chatId, [row(message)]);
    restart(bot);
    await drain(5);
    expect(net.historyCalls).toHaveLength(1);
    await receive(bot, wsEvent(message));
    await drain();
    gate.resolve();
    await drain();
    release();
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_race']);
  });

  it('没有水位（首次安装或文件丢失）不扫；水位略晚于现在（时钟小幅回拨）照扫', async () => {
    const fresh = newBot();
    net.chats.set(fresh.appId, [{ chatId: 'oc_restart_no_mark' }]);
    restart(fresh);
    await drain();
    expect(net.historyCalls).toEqual([]);

    const bot = newBot();
    const chatId = 'oc_restart_clock_back';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const now = T0 - 15_000;
    net.history.set(chatId, [row({ id: 'om_restart_clock_back', chatId, at: now - 1_000, mentions: [bot.openId] })]);
    restart(bot, now);
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_clock_back']);
  });

  it('一百五十个群：连接不等补扫，每群只读一次并限速，期间实时消息照常处理', async () => {
    const bot = newBot();
    const chats = Array.from({ length: 150 }, (_, index) => ({ chatId: `oc_restart_many_${index}` }));
    net.chats.set(bot.appId, chats);
    stoppedProcess(bot)();
    const last = chats.at(-1)!.chatId;
    net.history.set(last, [row({ id: 'om_restart_many', chatId: last, at: STOPPED + 1_000, mentions: [bot.openId] })]);
    restart(bot);
    await drain(5);
    expect(net.historyCalls.length).toBeLessThan(25);
    await receive(bot, wsEvent({ id: 'om_restart_live', chatId: chats[0]!.chatId, at: BACK, mentions: [bot.openId] }));
    await drain(5);
    expect(turnIds(bot)).toEqual(['om_restart_live']);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(net.historyCalls.length).toBeLessThan(100);
    await vi.advanceTimersByTimeAsync(7_000);
    await drain();
    expect(net.historyCalls.map(call => call.chatId).sort()).toEqual(chats.map(chat => chat.chatId).sort());
    expect(turnIds(bot)).toEqual(['om_restart_live', 'om_restart_many']);
  });

  it('被限频时退避后重读，不算失败', async () => {
    const bot = newBot();
    const chatId = 'oc_restart_limited';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    net.history.set(chatId, [row({ id: 'om_restart_limited', chatId, at: STOPPED + 1_000, mentions: [bot.openId] })]);
    net.historyFailure.set(chatId, Object.assign(new Error('frequency limited'), { response: { status: 429 } }));
    restart(bot);
    await drain();
    expect(net.historyCalls).toHaveLength(1);
    net.historyFailure.clear();
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();
    expect(net.historyCalls).toHaveLength(2);
    expect(turnIds(bot)).toEqual(['om_restart_limited']);
  });

  it('部分群读失败：其余群先补上，60 秒后只重读失败的群', async () => {
    const bot = newBot();
    const [good, bad] = ['oc_restart_good', 'oc_restart_bad'];
    net.chats.set(bot.appId, [{ chatId: bad }, { chatId: good }]);
    stoppedProcess(bot)();
    for (const chatId of [good, bad]) {
      net.history.set(chatId, [row({ id: `om_${chatId}`, chatId, at: STOPPED + 1_000, mentions: [bot.openId] })]);
    }
    net.historyFailure.set(bad, new Error('ETIMEDOUT'));
    restart(bot);
    await drain();
    expect(turnIds(bot)).toEqual([`om_${good}`]);
    expect(checkpoint(bot).outageFrom).toBe(T0);

    net.historyFailure.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(turnIds(bot)).toEqual([`om_${good}`, `om_${bad}`]);
    expect(net.historyCalls.map(call => call.chatId)).toEqual([bad, good, bad]);
  });

  it('启动补扫被短断线打断：重连后仍补扫，不因不足 2 分钟丢掉缺口', async () => {
    const bot = newBot();
    const chatId = 'oc_restart_interrupted';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    net.history.set(chatId, [row({ id: 'om_restart_interrupted', chatId, at: STOPPED + 1_000, mentions: [bot.openId] })]);
    const gate = deferred();
    net.historyGate.set(chatId, gate.promise);
    restart(bot);
    await drain(5);
    disconnect(bot, BACK + 500, BACK + 1_000);
    net.historyGate.clear();
    gate.resolve();
    await drain();
    expect(turnIds(bot)).toEqual([]);
    await reconnect(bot, BACK + 5_000);
    expect(turnIds(bot)).toEqual(['om_restart_interrupted']);
  });

  it('刚发的消息照常走外部授权和输入捕获，停机期间的旧消息仍不触发', async () => {
    const authorizeExternalActor = vi.fn(async () => 'pass' as const);
    const captureHumanInput = vi.fn((_data: any) => false);
    const bot = newBot({ extraHandlers: { authorizeExternalActor, captureHumanInput } as any });
    const chatId = 'oc_restart_auth';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const now = T0 + HOUR;
    net.history.set(chatId, [
      row({ id: 'om_restart_auth_old', chatId, at: now - 10 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_restart_auth_new', chatId, at: now - 1_000, mentions: [bot.openId] }),
    ]);
    restart(bot, now);
    await drain();
    expect(captureHumanInput.mock.calls.map(([data]) => data.message.message_id)).toEqual(['om_restart_auth_new']);
    expect(authorizeExternalActor).toHaveBeenCalledTimes(1);
    expect(turnIds(bot)).toEqual(['om_restart_auth_new']);
  });

  /** 真实的输入捕获：插件登记一个提问，发起人之后说的话就是回答。 */
  async function captureBot(chatId: string) {
    const { createInputCaptureRuntime } = await import('../src/core/plugins/input-capture/runtime.js');
    const { createInputCaptureStore } = await import('../src/core/plugins/input-capture/store.js');
    const { captureInboundText } = await import('../src/im/lark/input-capture.js');
    cleanups.push(() => rmSync(join(config.session.dataDir, 'input-capture-v1'), { recursive: true, force: true }));
    const answers: string[] = [];
    let runtime: any;
    const bot = newBot({ extraHandlers: { captureHumanInput: (data: any) => captureInboundText(data, runtime, () => false) } as any });
    runtime = createInputCaptureRuntime({
      larkAppId: bot.appId, store: createInputCaptureStore(config.session.dataDir, bot.appId),
      session: (id: string) => ({ sessionId: id, larkAppId: bot.appId, chatId, anchor: chatId, ownerOpenId: USER, active: true, scope: 'chat', chatType: 'group' }),
      pluginEnabled: () => true, canTalk: () => true,
      deliver: async (_binding: any, input: any) => { answers.push(input.messageId); },
    });
    net.chats.set(bot.appId, [{ chatId }]);
    return { bot, answers, ask: () => runtime.register('sess_restart', { pluginId: 'p', requestId: 'confirm-delete', providerRef: 'r' }) };
  }

  it('补扫已处理过的消息重推时，不当成那一轮里才登记的提问的回答', async () => {
    const chatId = 'oc_restart_capture_repush';
    const { bot, answers, ask } = await captureBot(chatId);
    stoppedProcess(bot)();
    const message = { id: 'om_restart_said_before', chatId, at: STOPPED + 1_000, mentions: [bot.openId], text: '好的，继续清理旧目录' };
    net.history.set(chatId, [row(message)]);
    restart(bot, STOPPED + 20_000);
    await drain();
    ask();
    // 即使两台机器的时钟有差、消息看起来比提问新，已处理过的也不能再当回答。
    vi.setSystemTime(message.at + 5 * MIN);
    await receive(bot, wsEvent({ ...message, at: Date.now() }));
    await drain();
    expect(turnIds(bot)).toEqual([message.id]);
    expect(answers).toEqual([]);
  });

  it('提问登记之前说的话不是它的回答，按普通消息处理；登记之后说的才是', async () => {
    const chatId = 'oc_restart_capture_early';
    const { bot, answers, ask } = await captureBot(chatId);
    const stop = stoppedProcess(bot);
    vi.setSystemTime(T0 + 8_000);
    ask();
    stop();
    net.history.set(chatId, [
      // 早于登记 6 秒，超出跨时钟 skew 裕量，仍算旧话；1~2 秒级偏差由 skew 用例覆盖。
      row({ id: 'om_restart_early', chatId, at: T0 + 2_000, mentions: [bot.openId], text: '可以' }),
      row({ id: 'om_restart_answer', chatId, at: STOPPED + 1_000, mentions: [bot.openId], text: '确认' }),
    ]);
    restart(bot);
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_early']);
    expect(answers).toEqual(['om_restart_answer']);
  });

  it('新鲜补收消息命中失效绑定的终态捕获拒绝：单条隔离，不钉住整群断点', async () => {
    const chatId = 'oc_restart_terminal_capture';
    const { createInputCaptureRuntime } = await import('../src/core/plugins/input-capture/runtime.js');
    const { createInputCaptureStore } = await import('../src/core/plugins/input-capture/store.js');
    const { captureInboundText } = await import('../src/im/lark/input-capture.js');
    cleanups.push(() => rmSync(join(config.session.dataDir, 'input-capture-v1'), { recursive: true, force: true }));
    let sessionAlive = true;
    let runtime: any;
    const bot = newBot({ extraHandlers: {
      captureHumanInput: (data: any) => captureInboundText(data, runtime, () => false),
    } as any });
    runtime = createInputCaptureRuntime({
      larkAppId: bot.appId, store: createInputCaptureStore(config.session.dataDir, bot.appId),
      session: (id: string) => sessionAlive
        ? { sessionId: id, larkAppId: bot.appId, chatId, anchor: chatId, ownerOpenId: USER, active: true, scope: 'chat', chatType: 'group' }
        : undefined,
      pluginEnabled: () => true, canTalk: () => true, deliver: async () => {},
    });
    net.chats.set(bot.appId, [{ chatId }]);
    runtime.register('sess_dead', { pluginId: 'p', requestId: 'confirm-delete', providerRef: 'r' });
    stoppedProcess(bot)();
    // 重启后绑定对应的 CLI 会话没有恢复进 activeSessions：捕获按权威失效抛终态拒绝。
    sessionAlive = false;
    const message = { id: 'om_restart_terminal', chatId, at: STOPPED + 1_000, mentions: [bot.openId], text: '确认删除' };
    net.history.set(chatId, [row(message)]);
    restart(bot);
    await drain();
    // 终态拒绝被单条吞掉：这一遍正常收口，断点清除，不再每 60s 永久重试。
    expect(checkpoint(bot).outageFrom).toBeUndefined();
    // 终态消息不能回落成无关 Worker 提问。
    expect(turnIds(bot)).toEqual([]);
  });

  it('新鲜补收消息的非终态捕获错误仍然失败整遍并保留断点，不被误吞', async () => {
    const chatId = 'oc_restart_capture_transient';
    const bot = newBot({ extraHandlers: { captureHumanInput: () => { throw new Error('transient capture boom'); } } as any });
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const message = { id: 'om_restart_transient', chatId, at: STOPPED + 1_000, mentions: [bot.openId] };
    net.history.set(chatId, [row(message)]);
    restart(bot);
    await drain();
    expect(checkpoint(bot).outageFrom).toBe(T0);
    expect(turnIds(bot)).toEqual([]);
  });

  it('慢扫描跨过 2 分钟边界：新鲜度锚定窗口规划时刻，外部授权与派发不被降级丢失', async () => {
    const authorizeExternalActor = vi.fn(async () => 'pass' as const);
    const captureHumanInput = vi.fn((_data: any) => false);
    const bot = newBot({ extraHandlers: { authorizeExternalActor, captureHumanInput } as any });
    const chatId = 'oc_restart_slow_fresh';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    // 重连规划时消息 111 秒旧，仍在 2 分钟新鲜窗内。
    const at = BACK - 111_000;
    net.history.set(chatId, [row({ id: 'om_slow_fresh', chatId, at, mentions: [bot.openId] })]);
    const gate = deferred();
    net.historyGate.set(chatId, gate.promise);
    restart(bot);
    await drain(5);
    // 历史读取慢了 10 秒：按处理时刻算已 121 秒旧，但按窗口规划时刻仍新鲜。
    await vi.advanceTimersByTimeAsync(10_000);
    gate.resolve();
    await drain();
    expect(authorizeExternalActor).toHaveBeenCalledTimes(1);
    expect(turnIds(bot)).toEqual(['om_slow_fresh']);
  });

  it('union 查询返回飞书频控码：抛出的错误保留结构化 code，可被识别为限频以停止整遍', async () => {
    const bot = newBot();
    const chatId = 'oc_gap_union_rate';
    net.chats.set(bot.appId, [{ chatId }]);
    net.unionLookup.mockResolvedValue({
      status: 'retryable',
      error: 'Lark union_id lookup failed: code=99991400',
      code: 99991400,
    });
    net.history.set(chatId, [
      row({ id: 'om_rate', chatId, at: T0 + HOUR, sender: UNION_ONLY_USER, mentions: [bot.openId] }),
    ]);
    vi.setSystemTime(T0 + 2 * HOUR);
    let caught: unknown;
    try {
      await recoverIngressGapOnce({
        larkAppId: bot.appId,
        window: planIngressGapWindow(T0, Date.now())!,
        dispatch: () => {},
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    expect(isLarkFrequencyLimited(caught)).toBe(true);
  });

  it('union 限频被识别后停止整遍：被释放的 worker 不会再读后续群', async () => {
    const bot = newBot();
    const chats = ['oc_rl_bad', ...Array.from({ length: 6 }, (_, i) => `oc_rl_s${i + 1}`)];
    net.chats.set(bot.appId, chats.map(chatId => ({ chatId })));
    net.unionLookup.mockResolvedValue({
      status: 'retryable',
      error: 'Lark union_id lookup failed: code=99991400',
      code: 99991400,
    });
    for (const chatId of chats) {
      net.history.set(chatId, [
        row({ id: `om_${chatId}`, chatId, at: T0 + HOUR, sender: UNION_ONLY_USER, mentions: [bot.openId] }),
      ]);
    }
    // 除首个群外全部门闩占住，6 个 worker 中其余 5 个阻塞，第 7 个群等待被释放的 worker 领取。
    const gate = deferred();
    for (const chatId of chats.slice(1)) net.historyGate.set(chatId, gate.promise);
    vi.setSystemTime(T0 + 2 * HOUR);
    await expect(recoverIngressGapOnce({
      larkAppId: bot.appId,
      window: planIngressGapWindow(T0, Date.now())!,
      dispatch: () => {},
    })).rejects.toBeTruthy();
    await drain(5);
    const readChats = net.historyCalls.map(call => call.chatId);
    expect(readChats).toContain('oc_rl_bad');
    // 旧行为把限频当单群失败吞掉，bad 的 worker 会继续领取第 7 个群；修复后它随限频上抛。
    expect(readChats).not.toContain('oc_rl_s6');
    gate.resolve();
    for (const chatId of chats.slice(1)) net.historyGate.delete(chatId);
    await drain();
  });

  function unionOnlyMember(bot: Bot) {
    getBot(bot.appId).resolvedAllowedUsers = [USER];
    applyPlatformTeamSync(config.session.dataDir, {
      rev: 'restart-union', teams: [{ teamId: 't', teamName: 't', groupChatIds: [], bots: [{ appId: bot.appId, name: 'b' }], memberUnionIds: [UNION] }],
    } as any);
    cleanups.push(() => { for (const file of ['platform-team-sync.json', 'team-groups.json']) rmSync(join(config.session.dataDir, file), { force: true }); });
  }

  it('只凭团队身份授权的人、又查不到身份：不认领，留给带完整身份的重推', async () => {
    const bot = newBot();
    unionOnlyMember(bot);
    const chatId = 'oc_restart_union';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const message = { id: 'om_restart_union', chatId, at: STOPPED + 1_000, sender: UNION_ONLY_USER, mentions: [bot.openId] };
    net.history.set(chatId, [row(message), row({ id: 'om_restart_known', chatId, at: STOPPED + 1_100, mentions: [bot.openId] })]);
    restart(bot);
    await drain();
    // 本来就有权限的人不受影响；查不到身份的那条没有认领，也没有发授权申请。
    expect(turnIds(bot)).toEqual(['om_restart_known']);
    expect(hasClaimedMessage(bot.appId, message.id)).toBe(false);
    expect(net.outbound).not.toHaveBeenCalled();
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: { 'identity-unresolved': 1 } });

    const repush: any = wsEvent(message);
    repush.sender.sender_id.union_id = UNION;
    await receive(bot, repush);
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_known', message.id]);
  });

  it('通讯录查不到时从这条消息本身取身份，取到就直接处理', async () => {
    const bot = newBot();
    unionOnlyMember(bot);
    const chatId = 'oc_restart_union_message';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    net.messageUnion.mockResolvedValue(UNION);
    net.history.set(chatId, [row({ id: 'om_restart_union_message', chatId, at: STOPPED + 1_000, sender: UNION_ONLY_USER, mentions: [bot.openId] })]);
    restart(bot);
    await drain();
    expect(net.messageUnion).toHaveBeenCalledWith(bot.appId, 'om_restart_union_message');
    expect(turnIds(bot)).toEqual(['om_restart_union_message']);
  });

  it('等不到重推的老消息查不到身份：照原来交回入口判断', async () => {
    const bot = newBot();
    unionOnlyMember(bot);
    const chatId = 'oc_restart_union_old';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    net.history.set(chatId, [row({ id: 'om_restart_union_old', chatId, at: STOPPED + 1_000, sender: UNION_ONLY_USER, mentions: [bot.openId] })]);
    restart(bot, STOPPED + 7 * HOUR);
    await drain();
    expect(checkpoint(bot).lastScan).toMatchObject({ handedToEntry: 1, skipped: {} });
    expect(turnIds(bot)).toEqual([]);
  });

  it('补到的真人新消息清零机器人互聊计数，更早的不清', async () => {
    const { BotLoopBreaker } = await import('../src/services/bot-loop-breaker.js');
    const reset = vi.spyOn(BotLoopBreaker.prototype, 'humanMessage');
    try {
      const bot = newBot();
      net.chats.set(bot.appId, [{ chatId: 'oc_restart_loop_new' }, { chatId: 'oc_restart_loop_old' }]);
      stoppedProcess(bot)();
      const now = T0 + HOUR;
      net.history.set('oc_restart_loop_new', [row({ id: 'om_restart_loop_new', chatId: 'oc_restart_loop_new', at: now - 1_000, mentions: [bot.openId] })]);
      net.history.set('oc_restart_loop_old', [row({ id: 'om_restart_loop_old', chatId: 'oc_restart_loop_old', at: now - 10 * MIN, mentions: [bot.openId] })]);
      restart(bot, now);
      await drain();
      expect(turnIds(bot).sort()).toEqual(['om_restart_loop_new', 'om_restart_loop_old']);
      expect(reset.mock.calls.map(([chatId]) => chatId)).toEqual(['oc_restart_loop_new']);
    } finally { reset.mockRestore(); }
  });

  it('同行 Bot 的消息不算实时，仍按补收限量处理', async () => {
    const peer = 'ou_restart_peer_bot';
    const bot = newBot({ allowedUsers: [USER, peer] });
    const chatId = 'oc_restart_peer';
    net.chats.set(bot.appId, [{ chatId }]);
    stoppedProcess(bot)();
    const asked = STOPPED + 1_000;
    net.history.set(chatId, [row({
      id: 'om_restart_peer', chatId, at: asked, bot: 'cli_restart_peer_bot', botOpenId: peer, mentions: [bot.openId],
    })]);
    restart(bot);
    await drain();
    expect(turnIds(bot)).toEqual(['om_restart_peer']);
    expect(bot.turns[0]!.ctx.ingressGapDelivery).toEqual({ createdAt: asked });
  });
});

describe('补收窗口阈值边界', () => {
  it('断线恰好 2 分钟不补，超过 2 分钟才规划窗口', () => {
    const now = 1_000_000_000_000;
    expect(planIngressGapWindow(now - INGRESS_GAP_THRESHOLD_MS, now)).toBeUndefined();
    expect(planIngressGapWindow(now - INGRESS_GAP_THRESHOLD_MS - 1, now)).toBeDefined();
  });

  it('仅对历史扫描的超时和扫描上限错误判定为窗口溢出错误', () => {
    expect(isIngressGapWindowOverflowError(new Error('primary ingress recovery timed out after 120000ms'))).toBe(false);
    expect(isIngressGapWindowOverflowError(new IngressGapRecoveryTimeoutError(
      'primary ingress recovery timed out after 120000ms', 'scan',
    ))).toBe(true);
    expect(isIngressGapWindowOverflowError(new IngressGapRecoveryTimeoutError(
      'primary ingress recovery timed out after 120000ms', 'postprocess',
    ))).toBe(false);
    expect(isIngressGapWindowOverflowError(new Error('1 of 1 chat(s) failed: oc_demo: primary ingress recover chat oc_demo timed out after 15000ms'))).toBe(true);
    expect(isIngressGapWindowOverflowError(new Error('history scan limit reached in 1 chat(s): oc_demo; oldest messages remain unscanned'))).toBe(true);
    expect(isIngressGapWindowOverflowError(new Error('network ECONNRESET'))).toBe(false);
    expect(isIngressGapWindowOverflowError(new Error('known p2p chats unavailable'))).toBe(false);
    // 列群、消息详情等其他阶段的超时与窗口宽度无关，不能触发缩窄。
    expect(isIngressGapWindowOverflowError(new Error('ingress gap list chats timed out after 120000ms'))).toBe(false);
    expect(isIngressGapWindowOverflowError(new Error('primary ingress hydrate message om_demo timed out after 15000ms'))).toBe(false);
  });

  it('整遍看门狗只在活跃 worker 全部处于历史读取时提供 scan 证据', () => {
    expect(primaryIngressRecoveryWatchdogStage(['scan'])).toBe('scan');
    expect(primaryIngressRecoveryWatchdogStage(['scan', 'scan'])).toBe('scan');
    expect(primaryIngressRecoveryWatchdogStage(['scan', 'postprocess'])).toBe('postprocess');
    expect(primaryIngressRecoveryWatchdogStage(['postprocess'])).toBe('postprocess');
    expect(primaryIngressRecoveryWatchdogStage([])).toBe('postprocess');
  });

  it('连续超时或扫描上限后自动将超宽窗口缩窄到最近 15 分钟，已不大于 15 分钟时不重复缩窄', () => {
    const now = 1_000_000_000_000;
    const wide = planIngressGapWindow(now - 2 * HOUR, now)!;
    const narrowed = narrowIngressGapWindowOnFailure(wide, now);
    expect(narrowed).toBeDefined();
    expect(narrowed!.since).toBe(now - INGRESS_GAP_NARROW_WINDOW_MS);
    expect(narrowed!.outageFrom).toBe(now - INGRESS_GAP_NARROW_WINDOW_MS);
    expect(narrowed!.capped).toBe(true);
    expect(narrowed!.narrowed).toBe(true);
    expect(narrowIngressGapWindowOnFailure(narrowed!, now)).toBeUndefined();
  });

  it('连续 3 次超时失败后自动缩窄大窗口到最近 15 分钟并成功收口', async () => {
    const bot = newBot();
    const chatId = 'oc_overflow_narrow';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    const disconnectAt = T0;
    const reconnectAt = T0 + 2 * HOUR;
    vi.setSystemTime(disconnectAt);
    net.transports.get(bot.appId)!.lifecycle.onReconnecting(disconnectAt);
    net.historyFailure.set(chatId, new Error(`primary ingress recover chat ${chatId} timed out after 15000ms`));
    vi.setSystemTime(reconnectAt);
    net.transports.get(bot.appId)!.lifecycle.onReconnected();
    await drain();
    // 第 1 次超时后仍是原始 ~2h 窗口
    expect(net.historyCalls.at(-1)?.startTimeMs).toBeLessThan(reconnectAt - HOUR);

    // 第 2 次超时
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(net.historyCalls.at(-1)?.startTimeMs).toBeLessThan(reconnectAt - HOUR);

    // 第 3 次超时后触发缩窄到最近 15 分钟
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(checkpoint(bot).outageFrom).toBeGreaterThanOrEqual(Date.now() - INGRESS_GAP_NARROW_WINDOW_MS - 1_000);

    // 第 4 次重试清掉故障，按缩窄后的 15 分钟窗口成功补拉最近热消息并清掉 outageFrom
    net.historyFailure.delete(chatId);
    const hotMsgAt = Date.now() - 5 * MIN;
    net.history.set(chatId, [row({ id: 'om_hot_after_narrow', chatId, at: hotMsgAt, mentions: [bot.openId] })]);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(checkpoint(bot).outageFrom).toBeUndefined();
    expect(turnIds(bot)).toEqual(['om_hot_after_narrow']);
  });

  it('普通瞬时网络错误连续 3 次不误触发窗口缩窄', async () => {
    const bot = newBot();
    const chatId = 'oc_transient_no_narrow';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    const disconnectAt = T0;
    const reconnectAt = T0 + 2 * HOUR;
    vi.setSystemTime(disconnectAt);
    net.transports.get(bot.appId)!.lifecycle.onReconnecting(disconnectAt);
    net.historyFailure.set(chatId, new Error('network ECONNRESET'));
    vi.setSystemTime(reconnectAt);
    net.transports.get(bot.appId)!.lifecycle.onReconnected();
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    // 普通网络错误不应把 2 小时断线起点缩窄到最近 15 分钟
    expect(checkpoint(bot).outageFrom).toBe(disconnectAt);
  });

  it('列群阶段连续超时与窗口宽度无关，不触发缩窄', async () => {
    const bot = newBot();
    const chatId = 'oc_list_timeout';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    const disconnectAt = T0;
    const reconnectAt = T0 + 2 * HOUR;
    vi.setSystemTime(disconnectAt);
    lifecycle(bot).onReconnecting(disconnectAt);
    // 列群（/im/v1/chats 翻页）看门狗超时，错误标签不含扫描阶段名。
    const originalChats = net.chats;
    net.chats = { get: () => { throw new Error('ingress gap list chats timed out after 120000ms'); } } as any;
    vi.setSystemTime(reconnectAt);
    lifecycle(bot).onReconnected();
    await drain();
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await drain();
    }
    net.chats = originalChats;
    expect(checkpoint(bot).outageFrom).toBe(disconnectAt);
  });

  it('两次扫描超时后遇到普通网络错误会重置连续计数，再连续 3 次超时才缩窄', async () => {
    const bot = newBot();
    const chatId = 'oc_mixed_reset';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    const disconnectAt = T0;
    const reconnectAt = T0 + 2 * HOUR;
    vi.setSystemTime(disconnectAt);
    lifecycle(bot).onReconnecting(disconnectAt);
    const overflow = new Error(`primary ingress recover chat ${chatId} timed out after 15000ms`);
    const transient = new Error('network ECONNRESET');
    net.historyFailure.set(chatId, overflow);
    vi.setSystemTime(reconnectAt);
    lifecycle(bot).onReconnected();
    await drain(); // 第 1 次超时：计数 1
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 第 2 次超时：计数 2
    net.historyFailure.set(chatId, transient);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 普通网络错误：计数重置
    net.historyFailure.set(chatId, overflow);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 1
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 2，尚未缩窄
    expect(checkpoint(bot).outageFrom).toBe(disconnectAt);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 3，触发缩窄
    expect(checkpoint(bot).outageFrom).toBeGreaterThanOrEqual(Date.now() - INGRESS_GAP_NARROW_WINDOW_MS - 10_000);
  });

  it('补收重试期间连接再次断开会重置连续失败计数，新一段断线重新计 3 次', async () => {
    const bot = newBot();
    const chatId = 'oc_flap_reset';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    const disconnectAt = T0;
    const reconnectAt = T0 + 2 * HOUR;
    vi.setSystemTime(disconnectAt);
    lifecycle(bot).onReconnecting(disconnectAt);
    net.historyFailure.set(chatId, new Error(`primary ingress recover chat ${chatId} timed out after 15000ms`));
    vi.setSystemTime(reconnectAt);
    lifecycle(bot).onReconnected();
    await drain(); // 计数 1
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 2

    // 重试期间连接再次断开又恢复：这是新的一段，旧计数不应延续。
    const flapAt = reconnectAt + 2 * 60_000;
    vi.setSystemTime(flapAt);
    lifecycle(bot).onReconnecting(flapAt);
    lifecycle(bot).onReconnected();
    await drain(); // 新一段计数 1
    expect(checkpoint(bot).outageFrom).toBe(disconnectAt);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 2
    expect(checkpoint(bot).outageFrom).toBe(disconnectAt);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain(); // 计数 3，才缩窄
    expect(checkpoint(bot).outageFrom).toBeGreaterThanOrEqual(Date.now() - INGRESS_GAP_NARROW_WINDOW_MS - 10_000);
  });
});

describe('补收缩窄的持久化与阶段隔离', () => {
  async function thirdTimeoutNarrows(bot: Bot, chatId: string, reconnectAt: number): Promise<number> {
    net.historyFailure.set(chatId, new Error(`primary ingress recover chat ${chatId} timed out after 15000ms`));
    vi.setSystemTime(reconnectAt);
    lifecycle(bot).onReconnected();
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    const outageFrom = checkpoint(bot).outageFrom;
    expect(outageFrom).toBeGreaterThanOrEqual(Date.now() - INGRESS_GAP_NARROW_WINDOW_MS - 10_000);
    return outageFrom!;
  }

  it('分页成功但 union 查询连续触发整遍看门狗时不缩窄，恢复后原窗口消息仍补回', async () => {
    const bot = newBot();
    const chatId = 'oc_union_overall_timeout';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    vi.setSystemTime(T0);
    lifecycle(bot).onReconnecting();
    const reconnectAt = T0 + 2 * HOUR;
    net.history.set(chatId, [row({
      id: 'om_union_stall', chatId, at: reconnectAt - 30 * MIN, mentions: [bot.openId],
    })]);
    net.unionLookup.mockImplementation(() => new Promise<any>(() => {}));

    vi.setSystemTime(reconnectAt);
    lifecycle(bot).onReconnected();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await drain(5);
      expect(net.unionLookup).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(120_000);
      await drain();
      if (attempt < 2) await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(checkpoint(bot).outageFrom).toBe(T0);

    net.unionLookup.mockResolvedValue({ status: 'unavailable' });
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(turnIds(bot)).toEqual(['om_union_stall']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('缩窄落盘后重启不恢复原宽窗口', async () => {
    const bot = newBot();
    const chatId = 'oc_restart_narrowed';
    net.chats.set(bot.appId, [{ chatId }]);
    const first = start(bot);
    bot.link.lastInboundAt = T0;
    vi.setSystemTime(T0);
    lifecycle(bot).onReconnecting();
    const persisted = await thirdTimeoutNarrows(bot, chatId, T0 + 2 * HOUR);
    first.close();

    restartProcess();
    net.historyFailure.clear();
    const restartAt = Date.now() + 1_000;
    vi.setSystemTime(restartAt);
    net.history.set(chatId, [
      row({ id: 'om_cold_before_narrow', chatId, at: T0 + 30 * MIN, mentions: [bot.openId] }),
      row({ id: 'om_hot_after_restart', chatId, at: restartAt - 5 * MIN, mentions: [bot.openId] }),
    ]);
    start(bot);
    lifecycle(bot).onReconnected();
    await drain();

    expect(net.historyCalls.at(-1)!.startTimeMs).toBeGreaterThanOrEqual(persisted - 2 * MIN - 1_000);
    expect(turnIds(bot)).toEqual(['om_hot_after_restart']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('缩窄时推进 until，覆盖重连后三次失败期间的热消息', async () => {
    const bot = newBot();
    const chatId = 'oc_narrowed_until';
    net.chats.set(bot.appId, [{ chatId }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    vi.setSystemTime(T0);
    lifecycle(bot).onReconnecting();
    const reconnectAt = T0 + 2 * HOUR;
    await thirdTimeoutNarrows(bot, chatId, reconnectAt);

    net.historyFailure.clear();
    net.history.set(chatId, [row({
      id: 'om_between_until_and_narrow', chatId,
      at: reconnectAt + 90_000, mentions: [bot.openId],
    })]);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    expect(net.historyCalls.at(-1)!.endTimeMs).toBeGreaterThan(reconnectAt);
    expect(turnIds(bot)).toEqual(['om_between_until_and_narrow']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });

  it('缩窄清空 doneChats，已补完群在旧 until 内的新消息不会被跳过', async () => {
    const bot = newBot();
    const good = 'oc_done_good';
    const bad = 'oc_done_bad';
    net.chats.set(bot.appId, [{ chatId: good }, { chatId: bad }]);
    start(bot);
    bot.link.lastInboundAt = T0;
    vi.setSystemTime(T0);
    lifecycle(bot).onReconnecting();
    const reconnectAt = T0 + 2 * HOUR;
    await thirdTimeoutNarrows(bot, bad, reconnectAt);

    net.historyFailure.clear();
    net.history.set(good, [row({
      id: 'om_good_hot_after_done', chatId: good,
      at: reconnectAt - 5 * MIN, mentions: [bot.openId],
    })]);
    const callsBefore = net.historyCalls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    expect(net.historyCalls.slice(callsBefore).map(call => call.chatId)).toContain(good);
    expect(turnIds(bot)).toEqual(['om_good_hot_after_done']);
    expect(checkpoint(bot).outageFrom).toBeUndefined();
  });
});
