/**
 * 看板批次 → 管家群会话的一个回合（deliverOwnerBatchTurn）：
 *   - 管家会话在跑：注入同一个会话，带 owner 身份与附图；不新建会话；
 *   - 没有会话：发横幅、新建 chat 级会话、首轮就是批次消息；
 *   - 话题群：以横幅开话题（thread 级会话）；
 *   - 管家会话还在等开场（选仓库）：拒绝，留给重投，不抢开场 prompt。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    session: { get dataDir() { return tempDir; } },
    daemon: { backendType: 'pty', workingDir: '~', workingDirs: ['~'] },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const wp = vi.hoisted(() => ({
  forkWorker: vi.fn(),
  sendWorkerInput: vi.fn(() => true),
}));

vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: wp.forkWorker,
  sendWorkerInput: wp.sendWorkerInput,
  getCurrentCliVersion: vi.fn(() => '1.0.0-test'),
  // rememberLastCliInput consults this predicate; this fixture bot is
  // claude-code, so the real predicate is false.
  codexAppCleanInputAcceptedForSession: vi.fn(() => false),
  withActiveSessionKeyLock: vi.fn(async (_map: Map<string, any>, _key: string, action: () => any) => action()),
  setActiveSessionIfActive: vi.fn((map: Map<string, any>, key: string, ds: any) => {
    const current = map.get(key);
    if (current && current !== ds) return false;
    map.set(key, ds);
    return true;
  }),
  isRelayableRealSession: (ds: any) => !!ds?.worker || !!ds?.session?.cliId || !!ds?.session?.lastCliInput,
  isDisposableCommandScratch: () => false,
  getActiveSessionsRegistry: vi.fn(() => undefined),
  closeSession: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/bot-registry.js', () => {
  const bot = {
    config: { larkAppId: 'app_s', cliId: 'claude-code', steward: { enabled: true, chatId: 'oc_steward' } },
    botName: '管家',
    botOpenId: 'ou_bot',
    resolvedAllowedUsers: ['ou_owner'],
  };
  return {
    getBot: vi.fn(() => bot),
    getAllBots: vi.fn(() => [bot]),
    getOwnerOpenId: vi.fn(() => 'ou_owner'),
    findOncallChat: vi.fn(() => undefined),
    effectiveDefaultWorkingDir: vi.fn(() => undefined),
  };
});

const lark = vi.hoisted(() => ({
  chatMode: 'group' as 'group' | 'topic' | 'p2p',
  regularMode: 'chat' as 'chat' | 'chat-topic' | 'new-topic' | 'shared',
  sendMessage: vi.fn(async (..._args: unknown[]) => 'om_banner'),
  replyMessage: vi.fn(async (..._args: unknown[]) => 'om_reply'),
  uploadImage: vi.fn(async (_app: string, path: string) => `img_${path.split('/').pop()}`),
}));

vi.mock('../src/im/lark/client.js', () => ({
  getChatMode: vi.fn(async () => lark.chatMode),
  sendMessage: lark.sendMessage,
  replyMessage: lark.replyMessage,
  uploadImage: lark.uploadImage,
  downloadMessageResource: vi.fn(),
  listChatBotMembers: vi.fn(),
}));

vi.mock('../src/services/chat-reply-mode-store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/chat-reply-mode-store.js')>()),
  resolveRegularGroupMode: () => lark.regularMode,
}));

vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));
vi.mock('../src/core/session-activity.js', () => ({
  announceSessionRow: vi.fn(),
  announcePendingRepoSession: vi.fn(),
  markSessionActivity: vi.fn(),
  clearAgentAttention: vi.fn((ds: any) => {
    if (ds.agentAttention) { ds.agentAttention = undefined; return true; }
    return false;
  }),
  stampHumanActivity: vi.fn((session: any, at: number) => {
    session.lastHumanMessageAt = new Date(at).toISOString();
  }),
}));

import { deliverOwnerBatchTurn } from '../src/core/session-manager.js';
import { recordDispatchInputCommit } from '../src/core/dispatch.js';
import * as sessionStore from '../src/services/session-store.js';
import * as sessionActivity from '../src/core/session-activity.js';
import { sessionKey } from '../src/core/types.js';
import { isSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';

const INPUT = {
  larkAppId: 'app_s',
  chatId: 'oc_steward',
  turnId: 'board:app_s:1',
  prompt: '【决策看板 · 批次 #1】owner 提交了 1 项决定。',
  announcement: { texts: ['📥 收到 1 项'], images: [] as Array<{ type: 'image'; path: string; name: string }> },
  attachments: [{ type: 'image' as const, path: '/tmp/x.png', name: 'x.png' }],
  ownerOpenId: 'ou_owner',
  ownerName: 'owner',
  sessionTitle: '管家',
};

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'decision-board-delivery-'));
  sessionStore.init('app_s');
  lark.chatMode = 'group';
  lark.regularMode = 'chat';
  wp.forkWorker.mockClear();
  wp.sendWorkerInput.mockClear();
  lark.sendMessage.mockClear();
  lark.replyMessage.mockClear();
  lark.uploadImage.mockClear();
  vi.mocked(sessionActivity.markSessionActivity).mockClear();
  vi.mocked(sessionActivity.clearAgentAttention).mockClear();
  vi.mocked(sessionActivity.stampHumanActivity).mockClear();
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function liveSession(map: Map<string, any>, extra: Record<string, unknown> = {}) {
  const session = sessionStore.createSession('oc_steward', 'oc_steward', '管家', 'group');
  session.larkAppId = 'app_s';
  session.scope = 'chat';
  session.cliId = 'claude-code';
  sessionStore.updateSession(session);
  const ds = {
    session, worker: { killed: false }, workerPort: 1, workerToken: 't', larkAppId: 'app_s', chatId: 'oc_steward',
    chatType: 'group', scope: 'chat', spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true, ...extra,
  };
  map.set(sessionKey('oc_steward', 'app_s'), ds);
  return ds;
}

describe('deliverOwnerBatchTurn', () => {
  it('管家会话在跑：注入同一会话，回合带 owner 身份和附图，不新建会话', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map);
    const res = await deliverOwnerBatchTurn(INPUT, map, () => false);
    expect(res.sessionId).toBe(ds.session.sessionId);
    expect(lark.sendMessage).toHaveBeenCalledWith('app_s', 'oc_steward', '📥 收到 1 项');
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [target, payload, turnId, opts] = wp.sendWorkerInput.mock.calls[0] as any[];
    expect(target).toBe(ds);
    expect(turnId).toBe('board:app_s:1');
    expect(opts.trustedCaller).toEqual({ requestUserOpenId: 'ou_owner', requestLarkAppId: 'app_s', senderType: 'user' });
    expect(JSON.stringify(payload)).toContain('批次 #1');
    expect(JSON.stringify(payload)).toContain('/tmp/x.png');
    expect(wp.forkWorker).not.toHaveBeenCalled();
    expect(map.size).toBe(1);
  });

  it('Super-Agent 稳定 turnId 重投复用已交接会话，不向 Worker 注入第二次', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map);
    const input = {
      ...INPUT,
      turnId: 'sa-pt:om_crash:T-1',
      prompt: '继续处理崩溃前的原始消息',
      announcement: { texts: [], images: [] },
      attachments: [],
    };
    const first = await deliverOwnerBatchTurn(input, map, () => false);
    const second = await deliverOwnerBatchTurn(input, map, () => false);
    expect(second).toEqual({ sessionId: first.sessionId, created: false });
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(ds.superAgentAcceptedTurnIds?.has(input.turnId)).toBe(true);

    await deliverOwnerBatchTurn({ ...input, turnId: 'sa-pt:om_next:T-1' }, map, () => false);
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(2);
  });

  it('Super-Agent 重启仅由 Worker commit 收据抑制重投，未 commit 的进程内标记不误挡恢复', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map);
    const input = {
      ...INPUT,
      turnId: 'sa-pt:om_before_commit:T-1',
      announcement: { texts: [], images: [] },
      attachments: [],
    };
    await deliverOwnerBatchTurn(input, map, () => false);
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(1);

    const restarted = { ...ds, superAgentAcceptedTurnIds: undefined, worker: { killed: false } };
    map.set(sessionKey('oc_steward', 'app_s'), restarted);
    await deliverOwnerBatchTurn(input, map, () => false);
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(2);

    const committed = {
      ...restarted,
      superAgentAcceptedTurnIds: undefined,
      session: { ...restarted.session, scope: 'chat', workerGeneration: 1, currentReplyTarget: undefined, replyTargets: undefined },
    };
    expect(recordDispatchInputCommit(committed.session, input.turnId, 1)).toBe(true);
    expect(committed.session.superAgentInputReceipts?.[input.turnId]?.workerGeneration).toBe(1);
    map.set(sessionKey('oc_steward', 'app_s'), committed);
    const deduped = await deliverOwnerBatchTurn(input, map, () => false);
    expect(deduped.created).toBe(false);
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(2);
  });

  it('Super-Agent adopt 恢复精确 closed session，并按新会话显式工作目录启动', async () => {
    const map = new Map<string, any>();
    const old = liveSession(map);
    const oldId = old.session.sessionId;
    sessionStore.closeSession(oldId);
    map.clear();
    const adopted = await deliverOwnerBatchTurn({
      ...INPUT,
      turnId: 'sa-adopt:T-1:1000',
      prompt: '恢复原 transcript 后继续',
      announcement: { texts: [], images: [] },
      attachments: [],
      resumeClosedSessionId: oldId,
    }, map, () => false);
    expect(adopted.sessionId).toBe(oldId);
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
    expect(wp.sendWorkerInput).not.toHaveBeenCalled();

    const freshMap = new Map<string, any>();
    await deliverOwnerBatchTurn({
      ...INPUT,
      turnId: 'sa-init:T-2:1000',
      announcement: { texts: [], images: [] },
      attachments: [],
      workingDir: '/repo/superagent-explicit',
    }, freshMap, () => false);
    const fresh = freshMap.get(sessionKey('oc_steward', 'app_s'));
    expect(fresh.workingDir).toBe('/repo/superagent-explicit');
    expect(fresh.session.workingDir).toBe('/repo/superagent-explicit');
  });

  it('没有会话：新建 chat 级会话，首轮就是批次消息', async () => {
    const map = new Map<string, any>();
    const res = await deliverOwnerBatchTurn(INPUT, map, () => false);
    const ds = map.get(sessionKey('oc_steward', 'app_s'));
    expect(ds.session.sessionId).toBe(res.sessionId);
    expect(ds.scope).toBe('chat');
    expect(ds.session.ownerOpenId).toBe('ou_owner');
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
    const [, prompt, turnId] = wp.forkWorker.mock.calls[0] as any[];
    expect(turnId).toBe('board:app_s:1');
    expect(JSON.stringify(prompt)).toContain('批次 #1');
  });

  it('话题群：以横幅开话题，会话挂在横幅下', async () => {
    lark.chatMode = 'topic';
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn(INPUT, map, () => false);
    const ds = map.get(sessionKey('om_banner', 'app_s'));
    expect(ds?.scope).toBe('thread');
    expect(map.has(sessionKey('oc_steward', 'app_s'))).toBe(false);
  });

  it('管家会话还在选仓库：拒绝投递，不碰会话，横幅也不发（shared/chat 锚点在锁内检查后才发）', async () => {
    const map = new Map<string, any>();
    liveSession(map, { pendingRepo: true });
    await expect(deliverOwnerBatchTurn(INPUT, map, () => false)).rejects.toThrow(/pending_repo/);
    expect(wp.sendWorkerInput).not.toHaveBeenCalled();
    expect(wp.forkWorker).not.toHaveBeenCalled();
    expect(lark.sendMessage).not.toHaveBeenCalled();
  });

  it('话题群开场保留中：横幅本就是新话题锚点，照常发出', async () => {
    lark.chatMode = 'topic';
    const map = new Map<string, any>();
    liveSession(map, { pendingRepo: true });
    // chat 锚点上的保留会话挡的是 oc_steward，横幅是全新 om_ id，投递在新锚点上继续。
    await deliverOwnerBatchTurn(INPUT, map, () => false);
    expect(lark.sendMessage).toHaveBeenCalledTimes(1);
    expect(map.has(sessionKey('om_banner', 'app_s'))).toBe(true);
  });

  it('批次投递清掉管家的决策举手，并按真人消息刷新人活动钟', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map, { agentAttention: { kind: 'decision', reason: '等拍板', at: 1 } });
    await deliverOwnerBatchTurn(INPUT, map, () => false);
    expect(ds.agentAttention).toBeUndefined();
    expect(sessionActivity.clearAgentAttention).toHaveBeenCalledTimes(1);
    expect(sessionActivity.markSessionActivity).toHaveBeenCalledWith(
      expect.anything(), expect.any(Number), expect.objectContaining({ human: true }));
  });

  it('没有 owner 身份时不写人活动钟，但仍投递成功', async () => {
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn({ ...INPUT, ownerOpenId: undefined, ownerName: undefined }, map, () => false);
    const call = (sessionActivity.markSessionActivity as any).mock.calls[0];
    expect(call?.[2]?.human).toBeFalsy();
  });
});

describe('管家群里的回显', () => {
  const ECHO = {
    ...INPUT,
    announcement: {
      texts: ['📥 收到 2 项\n\n#1 a（待拍板）\n选：A 合\n附图：2 张（见下方图片）', '#2 b（待拍板）\n说明：\n续写的第二段'],
      images: [
        { type: 'image' as const, path: '/tmp/b1/001-1-a.png', name: '001-1-a.png' },
        { type: 'image' as const, path: '/tmp/b1/001-2-b.png', name: '001-2-b.png' },
      ],
    },
  };

  it('普通群：各段文字和附图按顺序发在群里，内容原样', async () => {
    const map = new Map<string, any>();
    liveSession(map);
    await deliverOwnerBatchTurn(ECHO, map, () => false);
    expect(lark.sendMessage.mock.calls.map(c => [c[2], c[3] ?? 'text'])).toEqual([
      [ECHO.announcement.texts[0], 'text'],
      [ECHO.announcement.texts[1], 'text'],
      [JSON.stringify({ image_key: 'img_001-1-a.png' }), 'image'],
      [JSON.stringify({ image_key: 'img_001-2-b.png' }), 'image'],
    ]);
    expect(lark.uploadImage.mock.calls.map(c => c[1])).toEqual(['/tmp/b1/001-1-a.png', '/tmp/b1/001-2-b.png']);
    expect(lark.replyMessage).not.toHaveBeenCalled();
  });

  it('话题群：第一段开话题，其余段落和附图都回复在这个话题里，不另开话题', async () => {
    lark.chatMode = 'topic';
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn(ECHO, map, () => false);
    expect(lark.sendMessage).toHaveBeenCalledTimes(1);
    expect(lark.sendMessage.mock.calls[0][2]).toBe(ECHO.announcement.texts[0]);
    expect(lark.replyMessage.mock.calls.map(c => [c[1], c[2], c[3], c[4]])).toEqual([
      ['om_banner', ECHO.announcement.texts[1], 'text', true],
      ['om_banner', JSON.stringify({ image_key: 'img_001-1-a.png' }), 'image', true],
      ['om_banner', JSON.stringify({ image_key: 'img_001-2-b.png' }), 'image', true],
    ]);
  });

  it('某张图上传失败只跳过那一张，其余照发，批次照常投递', async () => {
    lark.uploadImage.mockImplementationOnce(async () => { throw new Error('upload 500'); });
    const map = new Map<string, any>();
    const ds = liveSession(map);
    const res = await deliverOwnerBatchTurn(ECHO, map, () => false);
    expect(res.sessionId).toBe(ds.session.sessionId);
    expect(lark.sendMessage.mock.calls.filter(c => c[3] === 'image').map(c => c[2]))
      .toEqual([JSON.stringify({ image_key: 'img_001-2-b.png' })]);
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(1);
  });
});

describe('卡片公告投递', () => {
  const CARD = JSON.stringify({
    schema: '2.0', header: { title: { tag: 'plain_text', content: '决策看板 · 提示（1 项）' }, template: 'blue' },
    body: { elements: [{ tag: 'markdown', content: '[#1 事项](https://applink.feishu.cn/client/web_url/open)' }] },
  });
  const CARD_ECHO = {
    ...INPUT,
    announcement: {
      texts: ['📥 收到 2 项', '#2 b（待拍板）\n说明：\n第二段'],
      images: [
        { type: 'image' as const, path: '/tmp/b1/001-1-a.png', name: '001-1-a.png' },
        { type: 'image' as const, path: '/tmp/b1/001-2-b.png', name: '001-2-b.png' },
      ],
      card: CARD,
    },
  };
  const modes = [
    { name: 'topic', chatMode: 'topic' as const, regularMode: 'chat' as const, threaded: true, independent: true },
    { name: 'new-topic', chatMode: 'group' as const, regularMode: 'new-topic' as const, threaded: true, independent: true },
    { name: 'shared', chatMode: 'group' as const, regularMode: 'shared' as const, threaded: true, independent: false },
    { name: 'chat', chatMode: 'group' as const, regularMode: 'chat' as const, threaded: false, independent: false },
  ];

  it.each(modes)('$name：interactive 首条作为 bannerId，后续拆分与附图保持原顺序', async mode => {
    lark.chatMode = mode.chatMode;
    lark.regularMode = mode.regularMode;
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn(CARD_ECHO, map, () => false);
    expect(lark.sendMessage.mock.calls[0]!.slice(0, 5)).toEqual(['app_s', 'oc_steward', CARD, 'interactive', expect.any(String)]);
    if (mode.threaded) {
      expect(lark.sendMessage).toHaveBeenCalledTimes(1);
      expect(lark.replyMessage.mock.calls.map(c => [c[1], c[2], c[3], c[4]])).toEqual([
        ['om_banner', CARD_ECHO.announcement.texts[1], 'text', true],
        ['om_banner', JSON.stringify({ image_key: 'img_001-1-a.png' }), 'image', true],
        ['om_banner', JSON.stringify({ image_key: 'img_001-2-b.png' }), 'image', true],
      ]);
    } else {
      expect(lark.replyMessage).not.toHaveBeenCalled();
      expect(lark.sendMessage.mock.calls.slice(1).map(c => [c[2], c[3]])).toEqual([
        [CARD_ECHO.announcement.texts[1], 'text'],
        [JSON.stringify({ image_key: 'img_001-1-a.png' }), 'image'],
        [JSON.stringify({ image_key: 'img_001-2-b.png' }), 'image'],
      ]);
    }
    const ds = map.get(sessionKey(mode.independent ? 'om_banner' : 'oc_steward', 'app_s'));
    expect(ds.scope).toBe(mode.independent ? 'thread' : 'chat');
    if (mode.regularMode === 'shared') {
      expect(ds.session.turnReplyContexts[CARD_ECHO.turnId].target).toEqual({ mode: 'thread', rootMessageId: 'om_banner' });
    }
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
  });

  it.each(modes)('$name：卡片发送失败时用同一去重键回退纯文本，不阻塞批次', async mode => {
    lark.chatMode = mode.chatMode;
    lark.regularMode = mode.regularMode;
    lark.sendMessage.mockImplementationOnce(async () => { throw new Error('card rejected'); });
    const input = { ...INPUT, announcement: { texts: ['原纯文本横幅', '后续段落'], images: [], card: CARD } };
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn(input, map, () => false);
    const [cardCall, textCall] = lark.sendMessage.mock.calls;
    expect(cardCall.slice(0, 5)).toEqual(['app_s', 'oc_steward', CARD, 'interactive', expect.any(String)]);
    expect(textCall.slice(0, 5)).toEqual(['app_s', 'oc_steward', '原纯文本横幅', 'text', cardCall[4]]);
    if (mode.threaded) {
      expect(lark.replyMessage.mock.calls[0].slice(1, 5)).toEqual(['om_banner', '后续段落', 'text', true]);
    } else {
      expect(lark.sendMessage.mock.calls[2].slice(2, 4)).toEqual(['后续段落', 'text']);
      expect(lark.replyMessage).not.toHaveBeenCalled();
    }
    expect(map.has(sessionKey(mode.independent ? 'om_banner' : 'oc_steward', 'app_s'))).toBe(true);
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
  });
});

describe('静默回合（群秘书摘要）', () => {
  const SILENT = { ...INPUT, turnId: 'secretary:app_s:oc_steward:1', announcement: { texts: [], images: [] }, attachments: [], silent: true };

  it('会话在跑：不发横幅、不刷人活动钟、不清举手，回合按 turn 登记为静默', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map, { agentAttention: { kind: 'decision', reason: '等拍板', at: 1 } });
    await deliverOwnerBatchTurn(SILENT, map, () => false);
    expect(lark.sendMessage).not.toHaveBeenCalled();
    expect(lark.replyMessage).not.toHaveBeenCalled();
    expect(sessionActivity.markSessionActivity).not.toHaveBeenCalled();
    expect(sessionActivity.clearAgentAttention).not.toHaveBeenCalled();
    expect(wp.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(isSilentScheduledTurn(ds as any, SILENT.turnId)).toBe(true);
    // 静默只按 turn 生效，同会话的其它回合不受影响。
    expect(isSilentScheduledTurn(ds as any, 'other-turn')).toBe(false);
  });

  it('silent turns carry no reply reminder; ordinary batch turns still do', async () => {
    const map = new Map<string, any>();
    liveSession(map);
    await deliverOwnerBatchTurn(SILENT, map, () => false);
    expect(JSON.stringify((wp.sendWorkerInput.mock.calls.at(-1) as any[])[1])).not.toContain('botmux_reminder');
    await deliverOwnerBatchTurn({ ...INPUT, turnId: 'board:app_s:2' }, map, () => false);
    expect(JSON.stringify((wp.sendWorkerInput.mock.calls.at(-1) as any[])[1])).toContain('botmux_reminder');
  });

  it('注入失败且冷启动也抛错：撤销静默登记', async () => {
    const map = new Map<string, any>();
    const ds = liveSession(map);
    wp.sendWorkerInput.mockReturnValueOnce(false);
    wp.forkWorker.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    await expect(deliverOwnerBatchTurn(SILENT, map, () => false)).rejects.toThrow(/spawn failed/);
    expect(isSilentScheduledTurn(ds as any, SILENT.turnId)).toBe(false);
  });

  it('话题群没有会话：不发横幅，回落到 chat 锚点新建静默会话，不写人活动钟', async () => {
    lark.chatMode = 'topic';
    const map = new Map<string, any>();
    await deliverOwnerBatchTurn(SILENT, map, () => false);
    expect(lark.sendMessage).not.toHaveBeenCalled();
    const ds = map.get(sessionKey('oc_steward', 'app_s'));
    expect(ds?.scope).toBe('chat');
    expect(isSilentScheduledTurn(ds, SILENT.turnId)).toBe(true);
    expect(sessionActivity.stampHumanActivity).not.toHaveBeenCalled();
  });
});
