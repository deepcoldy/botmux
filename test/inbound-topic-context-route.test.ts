/**
 * End-to-end daemon route tests for inbound Feishu/Lark topic context and
 * bare-@mention handling (`handleNewTopic` + `handleThreadReply` in src/daemon.ts).
 *
 * Verifies real daemon wiring across:
 *   - main-timeline quote (`root_id` without `thread_id`) vs real topic reply (`thread_id`);
 *   - dual-lane delivery (`content` + `codexAppInput.additionalContext`) with zero network fetch;
 *   - fresh auto-create on `handleThreadReply` (no active session) inside an existing topic;
 *   - rapid consecutive `@mention` burst dedup, settlement re-arm, and `!accepted` rollback;
 *   - bare `@Bot` guidance in active topics (not silenced by dedup);
 *   - `/context-sharing` `strict` and `on-demand` policy isolation.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const ownRoot = `${process.env.TMPDIR ?? '/tmp'}/botmux-inbound-topic-ctx-${process.pid}`;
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
    listThreadMessages: vi.fn(async (..._args: any[]) => {
      throw new Error('must not fetch thread history on inbound hint path');
    }),
    getMessageDetail: vi.fn(async (..._args: any[]) => {
      throw new Error('must not fetch message detail on inbound hint path');
    }),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    resolveSender: vi.fn(async (_appId: string, openId?: string, senderType?: string) => (
      openId ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const } : undefined
    )),
    forkWorker: vi.fn((..._args: any[]) => undefined),
    sendWorkerInput: vi.fn((..._args: any[]) => true),
    downloadResources: vi.fn(async (..._args: any[]) => ({ attachments: [] as unknown[], needLogin: false })),
    createSession: vi.fn(function (chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') {
      return {
        sessionId: `sess-topic-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType,
      };
    }),
    updateSession: vi.fn(),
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
    listThreadMessages: mocks.listThreadMessages,
    getMessageDetail: mocks.getMessageDetail,
    getChatMode: mocks.getChatMode,
    getChatModeStrict: mocks.getChatMode,
    resolveMessageSenderUnionId: vi.fn(async () => null),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    getChatInfo: vi.fn(async () => ({ userCount: 3, botCount: 2 })),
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
    listSessions: () => [],
    listSessionsStrict: () => [],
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
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    downloadResources: (...args: any[]) => mocks.downloadResources(...args),
  };
});

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBot, registerBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { t } from '../src/i18n/index.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';
import {
  GROUP_CONTEXT_SETTINGS_FILE_ENV,
  setGroupContextSettings,
} from '../src/services/group-context-settings-store.js';

const PREVIOUS_GROUP_CONTEXT_SETTINGS_FILE = process.env[GROUP_CONTEXT_SETTINGS_FILE_ENV];

const APP_CLAUDE = 'cli_inbound_topic_claude';
const APP_CODEX = 'cli_inbound_topic_codex';
const APP_ZERO = 'cli_inbound_topic_zero';
const BOT_OPEN_CLAUDE = 'ou_inbound_topic_claude';
const BOT_OPEN_CODEX = 'ou_inbound_topic_codex';
const BOT_OPEN_ZERO = 'ou_inbound_topic_zero';
const OWNER = 'ou_inbound_topic_owner';
const CHAT_NORMAL = 'oc_inbound_topic_normal';
const CHAT_STRICT = 'oc_inbound_topic_strict';
const CHAT_ONDEMAND = 'oc_inbound_topic_ondemand';
const ROOT = 'om_inbound_topic_root';
const THREAD = 'omt_inbound_topic_1';

let msgSeq = 0;

function registerTestBot(
  appId: string,
  openId: string,
  cliId: 'claude-code' | 'codex-app',
  extraConfig: Record<string, unknown> = {},
): void {
  registerBot({
    larkAppId: appId,
    larkAppSecret: 'secret',
    cliId,
    allowedUsers: [OWNER],
    defaultWorkingDir: mocks.dataDir,
    lang: 'zh',
    ...extraConfig,
  } as any);
  const bot = getBot(appId);
  bot.resolvedAllowedUsers = [OWNER];
  bot.botOpenId = openId;
  bot.botName = 'TopicBot';
}

function makeInbound(opts: {
  appId?: string;
  botOpenId?: string;
  chatId?: string;
  scope?: 'thread' | 'chat';
  anchor?: string;
  text: string;
  mentionSelf?: boolean;
  selfName?: string;
  extraMentions?: Array<{ name: string; openId: string }>;
  rootId?: string;
  parentId?: string;
  threadId?: string;
}): { data: any; ctx: RoutingContext; messageId: string } {
  const appId = opts.appId ?? APP_CLAUDE;
  const botOpenId = opts.botOpenId ?? BOT_OPEN_CLAUDE;
  const chatId = opts.chatId ?? CHAT_NORMAL;
  const scope = opts.scope ?? 'thread';
  const messageId = `om_inbound_ctx_${++msgSeq}`;
  const mentionSelf = opts.mentionSelf ?? true;
  const selfName = opts.selfName ?? 'TopicBot';
  const anchor = opts.anchor ?? (scope === 'chat' ? chatId : (opts.rootId ?? messageId));
  const mentionRows: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  let mentionSeq = 1;
  if (mentionSelf) {
    textParts.push('@_user_1');
    mentionRows.push({ key: '@_user_1', name: selfName, id: { open_id: botOpenId }, id_type: 'open_id' });
    mentionSeq = 2;
  }
  for (const extra of opts.extraMentions ?? []) {
    const key = `@_user_${mentionSeq++}`;
    textParts.push(key);
    mentionRows.push({ key, name: extra.name, id: { open_id: extra.openId }, id_type: 'open_id' });
  }
  if (opts.text) textParts.push(opts.text);
  const rawText = textParts.join(' ');
  const data = {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
      ...(opts.parentId ? { parent_id: opts.parentId } : {}),
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      content: JSON.stringify({ text: rawText }),
      create_time: String(Date.now()),
      mentions: mentionRows,
    },
  };
  return {
    messageId,
    data,
    ctx: {
      chatId,
      messageId,
      chatType: 'group',
      scope,
      anchor,
      larkAppId: appId,
    } as RoutingContext,
  };
}

function seedActiveTopicSession(opts: {
  appId?: string;
  chatId?: string;
  anchor?: string;
  scope?: 'thread' | 'chat';
  hasHistory?: boolean;
  soloSession?: boolean;
  promptInjection?: 'default' | 'none';
} = {}): DaemonSession {
  const appId = opts.appId ?? APP_CLAUDE;
  const chatId = opts.chatId ?? CHAT_NORMAL;
  const anchor = opts.anchor ?? ROOT;
  const scope = opts.scope ?? 'thread';
  const ds = {
    session: {
      sessionId: `sess-live-${++msgSeq}`,
      chatId,
      rootMessageId: anchor,
      title: 'live topic',
      status: 'active',
      createdAt: new Date().toISOString(),
      chatType: 'group',
      larkAppId: appId,
      ownerOpenId: OWNER,
      scope,
      ...(opts.promptInjection ? { promptInjection: opts.promptInjection } : {}),
      cliId: 'claude-code',
      cliSessionId: 'cli-live-1',
    },
    worker: { killed: false, send: vi.fn() },
    workerPort: 43210,
    workerToken: 'tok',
    larkAppId: appId,
    chatId,
    chatType: 'group',
    scope,
    spawnedAt: Date.now() - 60_000,
    cliVersion: '1.0.0',
    lastMessageAt: Date.now() - 5_000,
    hasHistory: opts.hasHistory ?? true,
    soloSession: opts.soloSession ?? false,
    workingDir: mocks.dataDir,
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(anchor, appId), ds);
  return ds;
}

function collectCodexContextText(payload: any): string {
  const ctx = payload?.codexAppInput?.additionalContext;
  if (!ctx || typeof ctx !== 'object') return '';
  return Object.values(ctx).map((entry: any) => String(entry?.value ?? '')).join('\n');
}

beforeEach(async () => {
  vi.clearAllMocks();
  rmSync(mocks.ownRoot, { recursive: true, force: true });
  mkdirSync(mocks.dataDir, { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([]));
  process.env[GROUP_CONTEXT_SETTINGS_FILE_ENV] = join(mocks.dataDir, 'group-context-settings.json');
  registerTestBot(APP_CLAUDE, BOT_OPEN_CLAUDE, 'claude-code');
  registerTestBot(APP_CODEX, BOT_OPEN_CODEX, 'codex-app');
  registerTestBot(APP_ZERO, BOT_OPEN_ZERO, 'claude-code', { promptInjection: 'none' });
  activeSessions.clear();
  setActiveSessionsRegistry(activeSessions);
  mocks.getChatMode.mockResolvedValue('group');
  mocks.sendWorkerInput.mockReturnValue(true);
});

afterAll(() => {
  if (PREVIOUS_GROUP_CONTEXT_SETTINGS_FILE === undefined) {
    delete process.env[GROUP_CONTEXT_SETTINGS_FILE_ENV];
  } else {
    process.env[GROUP_CONTEXT_SETTINGS_FILE_ENV] = PREVIOUS_GROUP_CONTEXT_SETTINGS_FILE;
  }
  setActiveSessionsRegistry(undefined);
  rmSync(mocks.ownRoot, { recursive: true, force: true });
});

describe('inbound topic context & bare-@mention (real daemon routes)', () => {
  it('does NOT emit a false-positive topic hint on a main-timeline quote (root_id without thread_id)', async () => {
    const { data, ctx } = makeInbound({
      scope: 'chat',
      anchor: CHAT_NORMAL,
      rootId: 'om_quoted_main',
      parentId: 'om_quoted_main',
      text: '帮我看一下这条',
    });

    await handleNewTopic(data, ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const payload = mocks.forkWorker.mock.calls[0]![1];
    expect(String(payload.content)).toContain('botmux quoted om_quoted_main');
    expect(String(payload.content)).not.toContain(t('prompt.topic_context', undefined, 'zh'));
    expect(String(payload.content)).not.toContain('botmux history');
    expect(mocks.listThreadMessages).not.toHaveBeenCalled();
    expect(mocks.getMessageDetail).not.toHaveBeenCalled();
  });

  it('delivers first-turn topic hint to both promptContent and codex-app sidecar lane with zero fetch', async () => {
    const { data, ctx } = makeInbound({
      appId: APP_CODEX,
      botOpenId: BOT_OPEN_CODEX,
      scope: 'thread',
      anchor: ROOT,
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '总结一下前面讨论',
    });

    await handleNewTopic(data, ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const payload = mocks.forkWorker.mock.calls[0]![1];
    const expectedHint = t('prompt.topic_context', undefined, 'zh');
    expect(String(payload.content)).toContain(expectedHint);
    expect(collectCodexContextText(payload)).toContain(expectedHint);
    expect(activeSessions.get(sessionKey(ROOT, APP_CODEX))?.topicContextHintPending).toBeDefined();
    expect(mocks.listThreadMessages).not.toHaveBeenCalled();
    expect(mocks.getMessageDetail).not.toHaveBeenCalled();
  });

  it('dedupes rapid consecutive @mentions in an active group topic and re-arms after settlement', async () => {
    const ds = seedActiveTopicSession();
    const followupHint = t('prompt.topic_context_followup', undefined, 'zh');

    // 1. First subsequent explicit @mention emits the follow-up topic hint.
    const first = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '顺便看下刚才的报错',
    });
    await handleThreadReply(first.data, first.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(String(mocks.sendWorkerInput.mock.calls[0]![1].content)).toContain(followupHint);
    expect(ds.topicContextHintPending?.turnId).toBe(first.messageId);

    // 2. Rapid consecutive @mention before settlement is deduped and advances turnId.
    const burst = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '补充一条日志',
    });
    await handleThreadReply(burst.data, burst.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(2);
    expect(String(mocks.sendWorkerInput.mock.calls[1]![1].content)).not.toContain(followupHint);
    expect(ds.topicContextHintPending?.turnId).toBe(burst.messageId);

    // 3. Once the burst turn settles, the next explicit @mention re-arms and emits again.
    ds.completedIdleTurnId = burst.messageId;
    const afterSettle = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '现在怎么看？',
    });
    await handleThreadReply(afterSettle.data, afterSettle.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(3);
    expect(String(mocks.sendWorkerInput.mock.calls[2]![1].content)).toContain(followupHint);
    expect(ds.topicContextHintPending?.turnId).toBe(afterSettle.messageId);
  });

  it('does not arm dedup on a history-less bare @ so the first real follow-up hint still fires once history exists', async () => {
    const ds = seedActiveTopicSession();
    // Opening window: session exists but has no CLI history yet.
    ds.hasHistory = false;
    ds.session.cliSessionId = undefined;
    const followupHint = t('prompt.topic_context_followup', undefined, 'zh');

    // 1. Bare @ while history is still empty: generic guidance only, no witness.
    const bare = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '',
    });
    await handleThreadReply(bare.data, bare.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(String(mocks.sendWorkerInput.mock.calls[0]![1].content)).not.toContain(followupHint);
    expect(ds.topicContextHintPending).toBeUndefined();

    // 2. The opening turn establishes history before the bare marker settles.
    ds.hasHistory = true;
    ds.session.cliSessionId = 'cli-live-1';

    // 3. A real text @ must deliver the first effective follow-up history hint.
    const text = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '请分析前面的讨论',
    });
    await handleThreadReply(text.data, text.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(2);
    expect(String(mocks.sendWorkerInput.mock.calls[1]![1].content)).toContain(followupHint);
    expect(ds.topicContextHintPending?.turnId).toBe(text.messageId);
  });

  it('does not arm the topic-hint witness for a dormant raw passthrough reentry (literal command, hint never delivered)', async () => {
    const ds = seedActiveTopicSession();
    const followupHint = t('prompt.topic_context_followup', undefined, 'zh');
    const inbound = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '顺便看下模型配置',
    });
    // The upstream classifier re-enters a dormant raw command; the literal
    // `/model` goes through pendingRawInput / passthrough, NOT promptContent.
    inbound.ctx.dormantRawPassthroughReentry = { cmd: '/model', commandContent: '/model doubao' };

    await handleThreadReply(inbound.data, inbound.ctx);

    // The ordinary follow-up topic hint was never delivered on this raw turn, so
    // the dedup witness must not be armed (otherwise the next real @ is suppressed).
    expect(ds.topicContextHintPending).toBeUndefined();
    expect(String(mocks.sendWorkerInput.mock.calls[0]?.[1]?.content ?? '')).not.toContain(followupHint);
  });

  it('emits bare-mention topic guidance on bare @Bot in an active topic even when dedup is armed', async () => {
    const ds = seedActiveTopicSession();
    ds.topicContextHintPending = { turnId: 'om_prev_unsettled', at: Date.now() };

    const bare = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '',
    });
    await handleThreadReply(bare.data, bare.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(String(mocks.sendWorkerInput.mock.calls[0]![1].content)).toContain(
      t('prompt.bare_mention_topic_followup', undefined, 'zh'),
    );
  });

  it('strips the addressing self @ from promptContent for a quoted bare mention in an existing chat session', async () => {
    seedActiveTopicSession({ scope: 'chat', anchor: CHAT_NORMAL });

    const quotedBare = makeInbound({
      scope: 'chat',
      anchor: CHAT_NORMAL,
      rootId: 'om_quoted_question',
      parentId: 'om_quoted_question',
      text: '',
    });
    await handleThreadReply(quotedBare.data, quotedBare.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const content = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(content).toContain('botmux quoted om_quoted_question');
    expect(content).toContain(t('prompt.bare_mention_quoted', undefined, 'zh'));
    // The routing-only addressing token must not survive into the CLI composer.
    expect(content).not.toContain('@TopicBot');
  });

  it('strips a short-name self @ (e.g. @lcy) for a bare mention in an active topic', async () => {
    seedActiveTopicSession();

    const bare = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '',
      selfName: 'lcy',
    });
    await handleThreadReply(bare.data, bare.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const content = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(content).toContain(t('prompt.bare_mention_topic_followup', undefined, 'zh'));
    expect(content).not.toContain('@lcy');
  });

  it('strips the addressing self @ on the first turn (handleNewTopic) in a normal group', async () => {
    const bare = makeInbound({ scope: 'chat', anchor: CHAT_NORMAL, text: '' });
    await handleNewTopic(bare.data, bare.ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const content = String(mocks.forkWorker.mock.calls[0]![1].content);
    expect(content).toContain(t('prompt.bare_mention_empty', undefined, 'zh'));
    expect(content).not.toContain('@TopicBot');
  });

  it('keeps the self @ and other members’ @ when the message carries real prose', async () => {
    seedActiveTopicSession();

    const withProse = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '帮我看下这个报错',
      extraMentions: [{ name: 'Alice', openId: 'ou_alice_peer' }],
    });
    await handleThreadReply(withProse.data, withProse.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const content = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(content).toContain('@TopicBot');
    expect(content).toContain('@Alice');
    expect(content).toContain('帮我看下这个报错');
  });

  it('does not strip another bot’s @ in a quoted reply that does not address this bot', async () => {
    seedActiveTopicSession({ scope: 'chat', anchor: CHAT_NORMAL });

    const quotedOther = makeInbound({
      scope: 'chat',
      anchor: CHAT_NORMAL,
      rootId: 'om_quoted_other',
      parentId: 'om_quoted_other',
      mentionSelf: false,
      text: '',
      extraMentions: [{ name: 'OtherBot', openId: 'ou_other_bot' }],
    });
    await handleThreadReply(quotedOther.data, quotedOther.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const content = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(content).toContain('botmux quoted om_quoted_other');
    expect(content).toContain('@OtherBot');
    expect(content).not.toContain(t('prompt.bare_mention_quoted', undefined, 'zh'));
  });

  it('preserves the literal body under zero prompt injection instead of sending an empty prompt', async () => {
    seedActiveTopicSession({ appId: APP_ZERO, promptInjection: 'none' });

    const bare = makeInbound({
      appId: APP_ZERO,
      botOpenId: BOT_OPEN_ZERO,
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '',
    });
    await handleThreadReply(bare.data, bare.ctx);

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const content = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(content.length).toBeGreaterThan(0);
    expect(content).toContain('@TopicBot');
  });

  it('rolls back topicContextHintPending when sendWorkerInput refuses a turn (!accepted)', async () => {
    const ds = seedActiveTopicSession();
    const followupHint = t('prompt.topic_context_followup', undefined, 'zh');
    mocks.sendWorkerInput.mockReturnValueOnce(false).mockReturnValueOnce(true);

    const rejected = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '第一次尝试',
    });
    await handleThreadReply(rejected.data, rejected.ctx);
    expect(ds.topicContextHintPending).toBeUndefined();

    const retry = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '重试一下',
    });
    await handleThreadReply(retry.data, retry.ctx);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(2);
    expect(String(mocks.sendWorkerInput.mock.calls[1]![1].content)).toContain(followupHint);
    expect(ds.topicContextHintPending?.turnId).toBe(retry.messageId);
  });

  it('emits first-turn topic hint on handleThreadReply fresh auto-create inside an existing topic', async () => {
    const fresh = makeInbound({
      rootId: ROOT,
      parentId: ROOT,
      threadId: THREAD,
      text: '帮我接手这个话题',
    });
    await handleThreadReply(fresh.data, fresh.ctx);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(String(mocks.forkWorker.mock.calls[0]![1].content)).toContain(
      t('prompt.topic_context', undefined, 'zh'),
    );
    expect(activeSessions.get(sessionKey(ROOT, APP_CLAUDE))?.topicContextHintPending?.turnId).toBe(fresh.messageId);
  });

  it('strictly respects /context-sharing strict and on-demand policies on real daemon routes', async () => {
    for (const app of [APP_CLAUDE, APP_CODEX]) await setGroupContextSettings(app, CHAT_STRICT, { enabled: true, allowHistoryLookup: false });
    for (const app of [APP_CLAUDE, APP_CODEX]) await setGroupContextSettings(app, CHAT_ONDEMAND, { enabled: true, allowHistoryLookup: true });

    // strict: bare @ in an existing topic must NOT mention botmux history or botmux quoted.
    const strictBare = makeInbound({
      chatId: CHAT_STRICT,
      anchor: 'om_strict_root',
      rootId: 'om_strict_root',
      parentId: 'om_sibling',
      threadId: 'omt_strict',
      text: '',
    });
    await handleNewTopic(strictBare.data, strictBare.ctx);
    const strictPayload = String(mocks.forkWorker.mock.calls[0]![1].content);
    expect(strictPayload).toContain(t('prompt.bare_mention_empty', undefined, 'zh'));
    expect(strictPayload).not.toContain('botmux history');
    expect(strictPayload).not.toContain('botmux quoted');

    // on-demand: text reply in an existing topic defers history lookup to <shared_group_context>;
    // bare @ in an existing topic uses bare_mention_topic without unrestricted botmux history.
    const onDemandText = makeInbound({
      chatId: CHAT_ONDEMAND,
      anchor: 'om_ondemand_new_root',
      rootId: 'om_ondemand_new_root',
      parentId: 'om_ondemand_new_root',
      threadId: 'omt_ondemand_new',
      text: '帮我跟进一下',
    });
    await handleNewTopic(onDemandText.data, onDemandText.ctx);
    const onDemandTextPayload = String(mocks.forkWorker.mock.calls[1]![1].content);
    expect(onDemandTextPayload).not.toContain(t('prompt.topic_context', undefined, 'zh'));
    expect(onDemandTextPayload).not.toContain('botmux history');

    const onDemandDs = seedActiveTopicSession({
      chatId: CHAT_ONDEMAND,
      anchor: 'om_ondemand_root',
    });
    const onDemandBare = makeInbound({
      chatId: CHAT_ONDEMAND,
      anchor: 'om_ondemand_root',
      rootId: 'om_ondemand_root',
      parentId: 'om_ondemand_root',
      threadId: 'omt_ondemand',
      text: '',
    });
    await handleThreadReply(onDemandBare.data, onDemandBare.ctx);
    const onDemandBarePayload = String(mocks.sendWorkerInput.mock.calls[0]![1].content);
    expect(onDemandBarePayload).toContain(t('prompt.bare_mention_topic', undefined, 'zh'));
    expect(onDemandBarePayload).not.toContain('botmux history');
    expect(onDemandDs.topicContextHintPending).toBeUndefined();
  });
});
