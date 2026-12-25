/**
 * 私聊 group 模式下「非文本种子」（转发消息集合 / 图片 / 文件）开群的两件事：
 *
 *  1. **群要自解释**：出生时把私聊原消息**转发**进新群当第一条消息。原来只发一条
 *     引言 + 正文摘录，而摘录只能摘 text —— 合并转发消息在那里被渲染成
 *     「（非文本消息）」，群里从此看不出自己是怎么来的。
 *  2. **AI 命名必须真的跑到**：birth 里唯一的文本来源是
 *     extractMessageTextForRouting，它只认 text/post，合并转发消息拿到的是 null。
 *     于是 scheduleSessionGroupTitle 收到空串 —— 而空串不是「白调一次」：title
 *     服务在**异步体内部**才 return，调用已经记了一次 attempt 并布下退避，三轮额度
 *     白烧一轮。表现就是转发消息开的群永远停在占位名，只能等后续文本消息自愈。
 *     修复后：出生侧对空串**不调度**，改由递归回来的 handleNewTopic 在消息**完整
 *     解析（合并转发已展开成 XML）之后**用真实内容调度一次。
 *
 * 用例跑**真实的建群递归**，只替身 createGroupWithBots（唯一的建群外部副作用）、
 * forwardMessage/sendMessage（飞书写接口）与 expandMergeForward（要联网拉子消息）。
 *
 * Run:  pnpm vitest run test/session-group-birth-forward-seed.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FORWARDED_XML = [
  '<forwarded_messages>',
  '  <participants>',
  '    <p id="A" open_id="ou_peer" type="user" name="同事" />',
  '  </participants>',
  '  <msg from="A">同学帮忙添加下设备</msg>',
  '  <msg from="A">文档的步骤三</msg>',
  '</forwarded_messages>',
].join('\n');

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-sg-fwd-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  return {
    dataDir,
    createGroupWithBots: vi.fn(),
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_intro'),
    forwardMessage: vi.fn(async () => 'om_forwarded'),
    getMessageDetail: vi.fn(),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_appId: string, openId?: string) => (
      openId ? { openId, type: 'user' as const } : undefined
    )),
    forkWorker: vi.fn(),
    downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
    // 真身要按父 message_id 逐条拉子消息；替身只复刻它的**契约**：把
    // parsed.content 换成渲染好的 <forwarded_messages> XML 并改 msgType。
    expandMergeForward: vi.fn(async (_appId: string, _msgId: string, parsed: any) => {
      parsed.content = FORWARDED_XML;
      parsed.msgType = 'merge_forward_expanded';
      return { extraResources: [] };
    }),
    scheduleSessionGroupTitle: vi.fn(),
    createdSessions: [] as any[],
    createSession: vi.fn(function (chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') {
      const session = {
        sessionId: `sess-fwd-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType,
      };
      mocks.createdSessions.push(session);
      return session;
    }),
    updateSession: vi.fn(),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
  })),
}));

vi.mock('../src/services/group-creator.js', async () => {
  const actual = await vi.importActual<any>('../src/services/group-creator.js');
  return { ...actual, createGroupWithBots: (...args: any[]) => mocks.createGroupWithBots(...args) };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    forwardMessage: (...args: any[]) => mocks.forwardMessage(...args),
    getMessageDetail: mocks.getMessageDetail,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
    getChatInfo: vi.fn(async () => ({ userCount: 1, botCount: 1 })),
    listChatBotMembers: vi.fn(async () => []),
    resolveAllowedUsersWithMap: vi.fn(async (_appId: string, users: string[]) => ({ resolved: users, map: new Map() })),
    sendUserMessage: vi.fn(async () => 'om_dm'),
    updateMessage: vi.fn(async () => undefined),
  };
});

vi.mock('../src/im/lark/merge-forward.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/merge-forward.js');
  return { ...actual, expandMergeForward: (...args: any[]) => mocks.expandMergeForward(...args) };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return { ...actual, createSession: mocks.createSession, updateSession: mocks.updateSession };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return { ...actual, forkWorker: (...args: any[]) => mocks.forkWorker(...args) };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return { ...actual, downloadResources: (...args: any[]) => mocks.downloadResources(...args) };
});

// 替身掉是为了能**数调用次数**：真身内部对 titled / in-flight 幂等，会把
// 「出生侧 + 解析后」重复调度这种回归掩盖掉。
vi.mock('../src/services/session-group-title.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-group-title.js');
  return { ...actual, scheduleSessionGroupTitle: (...args: any[]) => mocks.scheduleSessionGroupTitle(...args) };
});

import { TopicSendError } from '../src/cli/topic-send-guard.js';
import { registerBot, getBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
} from '../src/daemon.js';
import { initSessionGroups, getSessionGroup } from '../src/services/session-groups-store.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const APP = 'sg_fwd_app';
const DM_CHAT = 'oc_dm_fwd_source';
const BORN_GROUP = 'oc_born_fwd_group';
const OWNER = 'ou_fwd_owner';
const DM_MSG = 'om_dm_forward_seed';

function mergeForwardDmEvent(messageId = DM_MSG): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: DM_CHAT,
      chat_type: 'p2p',
      message_type: 'merge_forward',
      content: JSON.stringify({ content: '[合并转发]' }),
      create_time: String(Date.now()),
    },
  };
}

function textDmEvent(text: string, messageId: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: DM_CHAT,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function imageDmEvent(messageId: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: DM_CHAT,
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_seed' }),
      create_time: String(Date.now()),
    },
  };
}

function fileDmEvent(messageId: string, fileName?: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: DM_CHAT,
      chat_type: 'p2p',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v2_seed', ...(fileName ? { file_name: fileName } : {}) }),
      create_time: String(Date.now()),
    },
  };
}

function dmCtx(messageId: string): RoutingContext {
  return {
    chatId: DM_CHAT,
    messageId,
    chatType: 'p2p',
    scope: 'thread',
    anchor: messageId,
    larkAppId: APP,
  };
}

function createGroupResult(): any {
  return {
    ok: true,
    chatId: BORN_GROUP,
    creator: APP,
    invalidBotIds: [],
    invalidUserIds: [],
    invalidOwnerUnionIds: [],
    ownerTransferredTo: null,
    transferError: null,
    notifyMessageId: null,
    notifyError: null,
    shareLink: null,
    shareLinkError: null,
    oncallBindings: [],
    roleProfileBootstrapMessageId: null,
    roleProfileBootstrapError: null,
    kickoffMessageId: null,
    kickoffError: null,
  };
}

/** 群里发出去的引言正文（sendMessage 的第三个参数）。 */
function introTexts(): string[] {
  return mocks.sendMessage.mock.calls
    .filter(c => c[1] === BORN_GROUP && (c[3] ?? 'text') === 'text')
    .map(c => String(c[2]));
}

beforeEach(() => {
  vi.clearAllMocks();
  mkdirSync(mocks.dataDir, { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([]));
  rmSync(join(mocks.dataDir, `session-groups-${APP}.json`), { force: true });
  initSessionGroups(APP);
  activeSessions.clear();
  mocks.createdSessions.length = 0;
  mocks.replyMessage.mockResolvedValue('om_reply');
  mocks.sendMessage.mockResolvedValue('om_intro');
  mocks.forwardMessage.mockResolvedValue('om_forwarded');
  mocks.getChatMode.mockResolvedValue('group');
  mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
  mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
  mocks.resolveSender.mockImplementation(async (_appId: string, openId?: string) => (
    openId ? { openId, type: 'user' as const } : undefined
  ));
  mocks.expandMergeForward.mockImplementation(async (_appId: string, _msgId: string, parsed: any) => {
    parsed.content = FORWARDED_XML;
    parsed.msgType = 'merge_forward_expanded';
    return { extraResources: [] };
  });
  mocks.createGroupWithBots.mockResolvedValue(createGroupResult());
  mocks.getMessageDetail.mockReset().mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: false }] }));

  const workDir = join(mocks.dataDir, 'workdir');
  mkdirSync(workDir, { recursive: true });
  registerBot({
    larkAppId: APP,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    p2pMode: 'group',
    defaultWorkingDir: workDir,
    allowedUsers: [OWNER],
    // 群标签 / 群头像是 fire-and-forget 装饰步骤，与本用例无关且要联网。
    sessionGroup: { tag: { mode: 'off' }, avatar: 'off' },
  } as any);
  getBot(APP).resolvedAllowedUsers = [OWNER];
});

describe('会话群出生：原来源停止策略', () => {
  let unavailable: boolean;
  let writes: string[];
  beforeEach(() => {
    unavailable = false; writes = [];
    getBot(APP).config.topicUnavailablePolicy = 'stop';
    mocks.getMessageDetail.mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: unavailable }] }));
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      await args[6]?.beforeWrite?.(); writes.push('intro'); return 'om_intro';
    });
  });
  const noWorker = () => {
    expect(mocks.createdSessions).toEqual([]); expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.scheduleSessionGroupTitle).not.toHaveBeenCalled();
  };
  it.each(['deleted', 'unknown', 'network'] as const)('does not create a group for %s source evidence', async state => {
    mocks.getMessageDetail.mockImplementation(async (_app, id) => {
      if (state === 'network') throw new Error('read failed');
      return { items: [{ message_id: id, ...(state === 'deleted' ? { deleted: true } : {}) }] };
    });
    await expect(handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG))).rejects.toBeInstanceOf(TopicSendError);
    expect(mocks.createGroupWithBots).not.toHaveBeenCalled(); expect(mocks.forwardMessage).not.toHaveBeenCalled();
    expect(writes).toEqual([]); noWorker();
  });
  it('retains the frozen DM source when it changes during group creation', async () => {
    const ctx = dmCtx(DM_MSG);
    mocks.createGroupWithBots.mockImplementationOnce(async () => {
      unavailable = true; ctx.messageId = 'om_replacement'; return createGroupResult();
    });
    await expect(handleNewTopic(mergeForwardDmEvent(), ctx)).rejects.toBeInstanceOf(TopicSendError);
    expect(mocks.createGroupWithBots).toHaveBeenCalledTimes(1); expect(mocks.forwardMessage).not.toHaveBeenCalled();
    expect(mocks.getMessageDetail.mock.calls.every(([, id]) => id === DM_MSG)).toBe(true);
    expect(writes).toEqual([]); noWorker();
  });
  it('does not turn a shared forward guard rejection into an inline excerpt', async () => {
    mocks.forwardMessage.mockRejectedValueOnce(new TopicSendError('TOPIC_SEND_CHECK_FAILED', 'uncertain original'));
    await expect(handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG))).rejects.toBeInstanceOf(TopicSendError);
    expect(writes).toEqual([]); noWorker();
    // The admission wrapper may acknowledge the failure at the original DM.
    expect(mocks.replyMessage.mock.calls.every(([, id]) => id === DM_MSG)).toBe(true);
  });
  it('also guards intro writes when origin forwarding is disabled', async () => {
    getBot(APP).config.sessionGroup!.forwardOrigin = false;
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      unavailable = true; await args[6]?.beforeWrite?.(); writes.push('intro'); return 'om_intro';
    });
    await expect(handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG))).rejects.toBeInstanceOf(TopicSendError);
    expect(mocks.forwardMessage).not.toHaveBeenCalled(); expect(writes).toEqual([]); noWorker();
  });
  it('rechecks original source for each queued intro attempt', async () => {
    mocks.sendMessage.mockImplementation(async (...args: any[]) => {
      await args[6]?.beforeWrite?.(); writes.push('attempt'); unavailable = true;
      await args[6]?.beforeWrite?.(); writes.push('retry'); return 'om_intro';
    });
    await expect(handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG))).rejects.toBeInstanceOf(TopicSendError);
    expect(writes).toEqual(['attempt']); noWorker();
  });
  it('does not start a Worker if source becomes unavailable during the DM receipt', async () => {
    mocks.replyMessage.mockImplementationOnce(async () => { unavailable = true; return 'om_receipt'; });
    await expect(handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG))).rejects.toBeInstanceOf(TopicSendError);
    expect(writes).toEqual(['intro']); expect(getSessionGroup(BORN_GROUP)).toBeDefined(); noWorker();
  });
  it('allows an available source through the existing recursive birth path', async () => {
    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));
    expect(writes).toEqual(['intro']); expect(mocks.createdSessions).toHaveLength(1);
    expect(mocks.getMessageDetail).toHaveBeenCalledWith(APP, DM_MSG, { userCardContent: false, timeoutMs: 10000 });
  });
});

describe('会话群出生：转发消息集合种子', () => {
  it('把私聊原消息转发进新群，引言指向它而不是「（非文本消息）」', async () => {
    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));

    // 转发用的是**原私聊消息 id**（资源/子消息都挂在它上面）+ 新群 chat_id。
    expect(mocks.forwardMessage).toHaveBeenCalledTimes(1);
    expect(mocks.forwardMessage.mock.calls[0].slice(0, 3)).toEqual([APP, DM_MSG, BORN_GROUP]);

    const intro = introTexts()[0];
    expect(intro).toContain('原消息已转发到本群');
    expect(intro).not.toContain('（非文本消息）');
    // 引言仍然 @ 发起人，群成员一眼看出是谁开的。
    expect(intro).toContain(`<at user_id="${OWNER}"></at>`);
  });

  it('AI 命名用展开后的转发正文调度一次（旧行为是空串 → 永远停在占位名）', async () => {
    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));

    // 合并转发按**原私聊消息 id** 展开（子消息只认父 id）。
    expect(mocks.expandMergeForward).toHaveBeenCalledTimes(1);
    expect(mocks.expandMergeForward.mock.calls[0][1]).toBe(DM_MSG);

    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    const arg = mocks.scheduleSessionGroupTitle.mock.calls[0][0];
    expect(arg).toMatchObject({ larkAppId: APP, chatId: BORN_GROUP });
    // 关键回归点：不是空串，且确实是展开后的转发内容。
    expect(arg.userText.trim()).not.toBe('');
    expect(arg.userText).toContain('同学帮忙添加下设备');
  });

  it('出生时的占位群名仍可接受（真名由 AI 命名异步替换）', async () => {
    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));

    expect(mocks.createGroupWithBots).toHaveBeenCalledTimes(1);
    expect(mocks.createGroupWithBots.mock.calls[0][0].name).toBe('新会话');
    // 群已登记且仍未命名 —— 命名任务刚被调度出去。
    expect(getSessionGroup(BORN_GROUP)?.titled).toBeUndefined();
  });

  it('转发失败时降级成内联摘录引言，会话照常落在新群', async () => {
    mocks.forwardMessage.mockRejectedValue(new Error('forward not permitted'));

    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));

    const intro = introTexts()[0];
    expect(intro).toContain('（非文本消息）');
    expect(mocks.createdSessions).toHaveLength(1);
    expect(mocks.createdSessions[0].chatId).toBe(BORN_GROUP);
    // 引言仍在群里 → 首轮回复锚点还在群内，不会漏回私聊。
    expect(mocks.createdSessions[0].rootMessageId).toBe('om_intro');
    // 命名照常用展开后的正文，跟转发成败无关。
    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle.mock.calls[0][0].userText).toContain('同学帮忙添加下设备');
  });

  it('转发成功但引言发失败时，锚点回落到转发进来的那条群内消息', async () => {
    mocks.sendMessage.mockRejectedValue(new Error('send blocked'));

    await handleNewTopic(mergeForwardDmEvent(), dmCtx(DM_MSG));

    expect(mocks.createdSessions).toHaveLength(1);
    // 两条群内消息里只剩转发那条 —— 锚点必须落在它身上，而不是回落到私聊消息。
    expect(mocks.createdSessions[0].rootMessageId).toBe('om_forwarded');
    expect(mocks.createdSessions[0].rootMessageId).not.toBe(DM_MSG);
  });
});

describe('会话群出生：文本种子（对照）', () => {
  it('照旧在出生侧用原文调度一次，解析后不再重复调度', async () => {
    await handleNewTopic(textDmEvent('帮我修个登录超时的 bug', 'om_text_seed'), dmCtx('om_text_seed'));

    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle.mock.calls[0][0]).toEqual({
      larkAppId: APP,
      chatId: BORN_GROUP,
      userText: '帮我修个登录超时的 bug',
    });
    // 文本种子的占位名仍取原文前缀，不落到「新会话」。
    expect(mocks.createGroupWithBots.mock.calls[0][0].name).toBe('帮我修个登录超时的 bug');
  });

  it('文本种子也转发原消息（群里留下用户自己发的那一条）', async () => {
    await handleNewTopic(textDmEvent('帮我看看这个报错', 'om_text_fwd'), dmCtx('om_text_fwd'));

    expect(mocks.forwardMessage).toHaveBeenCalledTimes(1);
    expect(mocks.forwardMessage.mock.calls[0].slice(0, 3)).toEqual([APP, 'om_text_fwd', BORN_GROUP]);
    expect(introTexts()[0]).toContain('原消息已转发到本群');
  });
});

describe('会话群出生：sessionGroup.forwardOrigin=false', () => {
  it('关掉转发后只发引言，非文本种子回到「（非文本消息）」摘录', async () => {
    registerBot({
      larkAppId: APP,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      p2pMode: 'group',
      defaultWorkingDir: join(mocks.dataDir, 'workdir'),
      allowedUsers: [OWNER],
      sessionGroup: { tag: { mode: 'off' }, avatar: 'off', forwardOrigin: false },
    } as any);
    getBot(APP).resolvedAllowedUsers = [OWNER];

    await handleNewTopic(mergeForwardDmEvent('om_no_forward'), dmCtx('om_no_forward'));

    expect(mocks.forwardMessage).not.toHaveBeenCalled();
    expect(introTexts()[0]).toContain('（非文本消息）');
    // 命名不受开关影响：解析后的转发正文照样喂给 AI。
    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle.mock.calls[0][0].userText).toContain('同学帮忙添加下设备');
  });
});

/**
 * 零信息占位符种子：**不调度** AI 命名。
 *
 * 这些消息解析完只剩「发了个附件」这一个事实（`[图片 1]` / `[文件 1]` /
 * `[语音]`，以及合并转发**展开失败**时的兜底 `[合并转发消息]`——正好落在本 PR
 * 的主场景上）。喂给 AI 换来的是自信但空洞的名字，而改名成功会置 titled，
 * 把出生闸与自愈闸一起**永久**关死：代价从「暂时挂占位名、下一句真话就自愈」
 * 变成「永远错名且不可逆」。所以这里宁可不改名。
 *
 * 带文件名 / 图片 alt / 卡片标题的占位符不在此列——那是有效标题来源。
 */
describe('会话群出生：纯占位符种子不调度 AI 命名', () => {
  it('纯图片种子不调度，titled 保持未置位以便后续真消息自愈', async () => {
    await handleNewTopic(imageDmEvent('om_dm_image_seed'), dmCtx('om_dm_image_seed'));

    // 群照常建、照常转发原图——只是不拿它去提炼标题。
    expect(mocks.createGroupWithBots).toHaveBeenCalledTimes(1);
    expect(mocks.forwardMessage).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle).not.toHaveBeenCalled();

    // 关键：titled 没被置位 ⟹ 自愈闸仍开着。
    expect(getSessionGroup(BORN_GROUP)?.titled).toBeFalsy();
  });

  it('无文件名的文件种子不调度', async () => {
    await handleNewTopic(fileDmEvent('om_dm_file_noname'), dmCtx('om_dm_file_noname'));
    expect(mocks.scheduleSessionGroupTitle).not.toHaveBeenCalled();
  });

  it('带文件名的文件种子**照常调度**（文件名就是有效标题来源）', async () => {
    await handleNewTopic(fileDmEvent('om_dm_file_named', '季度汇报.pdf'), dmCtx('om_dm_file_named'));

    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle.mock.calls[0][0].userText).toContain('季度汇报.pdf');
  });

  it('合并转发**展开失败**时种子退回 `[合并转发消息]`，不调度', async () => {
    // expandMergeForward 的真身在早退/catch 两条路径上都**原样留下** parsed.content
    // （merge-forward.ts 的 `nodes.length === 0` 与 catch 分支），此时 content 还是
    // extractTextContent 给 merge_forward 的占位符。
    mocks.expandMergeForward.mockImplementation(async () => ({ extraResources: [] }));

    await handleNewTopic(mergeForwardDmEvent('om_dm_fwd_expand_fail'), dmCtx('om_dm_fwd_expand_fail'));

    expect(mocks.expandMergeForward).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle).not.toHaveBeenCalled();
    expect(getSessionGroup(BORN_GROUP)?.titled).toBeFalsy();
  });

  it('图文混排（图片 + 真实文字）照常调度', async () => {
    const ev = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_dm_post_mixed',
        chat_id: DM_CHAT,
        chat_type: 'p2p',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: { title: '', content: [[{ tag: 'text', text: '帮我看下这张监控图' }, { tag: 'img', image_key: 'i1' }]] },
        }),
        create_time: String(Date.now()),
      },
    };

    await handleNewTopic(ev, dmCtx('om_dm_post_mixed'));

    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionGroupTitle.mock.calls[0][0].userText).toContain('帮我看下这张监控图');
  });

  it.each([
    { label: '顶层附言', threadId: undefined },
    { label: '带 thread_id 的附言', threadId: 'omt_dm_coalesced_comment' },
  ] as const)('合并转发种子 + $label 在 p2pMode=group 建群时同时转发两条原消息且 AI 命名看到完整上下文', async ({ threadId }) => {
    const seed = mergeForwardDmEvent('om_dm_coalesced_seed');
    const followup = textDmEvent('<p>继续推进下</p>', 'om_dm_coalesced_comment');
    followup.message.root_id = 'om_dm_coalesced_seed';
    followup.message.parent_id = 'om_dm_coalesced_seed';
    if (threadId) followup.message.thread_id = threadId;

    await handleNewTopic(followup, {
      ...dmCtx('om_dm_coalesced_comment'),
      forwardSeedData: seed,
    });

    // Both the original forwarded seed and the user's comment are replayed into the born group in order.
    expect(mocks.forwardMessage.mock.calls.map(c => c[1])).toEqual([
      'om_dm_coalesced_seed',
      'om_dm_coalesced_comment',
    ]);
    // AI titling runs once after full parsing with BOTH expanded forward context and comment.
    expect(mocks.scheduleSessionGroupTitle).toHaveBeenCalledTimes(1);
    const titleText = mocks.scheduleSessionGroupTitle.mock.calls[0][0].userText as string;
    expect(titleText).toContain('同学帮忙添加下设备');
    expect(titleText).toContain('继续推进下');
  });
});

/**
 * 真机 ~/.botmux/config.json 里 "groupOwnerNotice": false 曾覆盖 group-creator 与
 * Dashboard 两条 @ 群主路径，却漏掉 session-group-birth 这条硬编码 @ 发起人的开场消息。
 * 这里驱动真实建群递归，验证关闭开关后：开场消息仍发送（introMessageId 仍是群内锚点），
 * 但文本里不再有任何 <at user_id= 标签；中英文、forwarded / inline fallback 都覆盖。
 */
describe('会话群出生：groupOwnerNotice=false 去 @ 但保留开场锚点', () => {
  let configDir: string;
  let configFile: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'botmux-sg-owner-notice-'));
    configFile = join(configDir, 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configFile);
    writeFileSync(configFile, JSON.stringify({ groupOwnerNotice: false }));
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(configDir, { recursive: true, force: true });
  });

  it('forwarded 分支：去掉 @，引言照发且 introMessageId 成为首轮群内锚点', async () => {
    await handleNewTopic(mergeForwardDmEvent(DM_MSG), dmCtx(DM_MSG));

    const intro = introTexts()[0];
    expect(intro).not.toContain('<at');
    expect(intro).not.toContain('user_id=');
    expect(intro).toContain('本次会话由私聊发起');
    expect(intro).toContain('原消息已转发到本群');
    // 开场消息确实发进了新群（om_intro 是 sendMessage 的替身返回值）。
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      APP, BORN_GROUP, expect.stringContaining('本次会话由私聊发起'), 'text',
    );
    // 锚点不变：首轮 session rootMessageId 仍是这条群内引言，而不是 DM/转发消息。
    expect(mocks.createdSessions).toHaveLength(1);
    expect(mocks.createdSessions[0].rootMessageId).toBe('om_intro');
  });

  it('inline fallback 分支（转发失败）：去掉 @，无 @ 引导句 + 原文摘录保留，锚点仍在', async () => {
    mocks.forwardMessage.mockRejectedValueOnce(new Error('forward not permitted'));

    await handleNewTopic(textDmEvent('帮我修个登录超时的 bug', 'om_inline_off'), dmCtx('om_inline_off'));

    const intro = introTexts()[0];
    expect(intro).not.toContain('<at');
    expect(intro).not.toContain('user_id=');
    expect(intro).toContain('本次会话由私聊发起：');
    expect(intro).toContain('帮我修个登录超时的 bug');
    expect(mocks.createdSessions[0].rootMessageId).toBe('om_intro');
  });

  it('英文 bot：无 @ 文案是自然的大写被动句，锚点保留', async () => {
    registerBot({
      larkAppId: APP,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      p2pMode: 'group',
      lang: 'en',
      defaultWorkingDir: join(mocks.dataDir, 'workdir'),
      allowedUsers: [OWNER],
      sessionGroup: { tag: { mode: 'off' }, avatar: 'off' },
    } as any);
    getBot(APP).resolvedAllowedUsers = [OWNER];

    await handleNewTopic(textDmEvent('fix the login timeout bug', 'om_en_off'), dmCtx('om_en_off'));

    const intro = introTexts()[0];
    expect(intro).not.toContain('<at');
    expect(intro).not.toContain('user_id=');
    // 默认转发成功 → forwarded 分支的英文无 @ 句式（em-dash 版）。
    expect(intro.startsWith('📥 This conversation was started from a DM —')).toBe(true);
    expect(intro).toContain('original message is forwarded above');
    expect(mocks.createdSessions[0].rootMessageId).toBe('om_intro');
  });

  it('配置显式 true 时 @ 发起人行为逐字保留；同进程改写 false 后下一次建群即生效', async () => {
    writeFileSync(configFile, JSON.stringify({ groupOwnerNotice: true }));
    invalidateGlobalConfigCache();

    await handleNewTopic(mergeForwardDmEvent('om_on_a'), dmCtx('om_on_a'));
    expect(introTexts()[0]).toContain(`<at user_id="${OWNER}"></at>`);

    // 模拟 Dashboard/CLI 同进程写入 false（mergeGlobalConfig 会使缓存即时失效）。
    const { setGroupOwnerNoticeEnabled } = await import('../src/global-config.js');
    setGroupOwnerNoticeEnabled(false);
    await handleNewTopic(mergeForwardDmEvent('om_off_b'), dmCtx('om_off_b'));
    const secondIntro = introTexts()[1];
    expect(secondIntro).not.toContain('<at');
    expect(secondIntro).toContain('本次会话由私聊发起');
  });
});
