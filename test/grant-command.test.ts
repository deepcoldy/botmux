/**
 * grant-command：parseGrantTarget 纯函数 + tryHandleGrantCommand 端到端（@bot /grant @user）。
 * Run: pnpm vitest run test/grant-command.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

// 拦截发卡/回执，避免真实 Lark API 调用。
const replyMock = vi.fn(async () => 'om_reply');
const getUserProfileMock = vi.fn(async (): Promise<{ name: string } | null> => null);
const findChatUserMemberMock = vi.fn(async (): Promise<{ openId: string; name?: string } | null> => null);
const listChatUserMembersMock = vi.fn(async (): Promise<Array<{ openId: string; name?: string }>> => []);
const listObservedMock = vi.fn((): any[] => []);
vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    replyMessage: (...a: any[]) => replyMock(...a),
    getUserProfile: (...a: any[]) => getUserProfileMock(...a),
    findChatUserMember: (...a: any[]) => findChatUserMemberMock(...a),
    listChatUserMembers: (...a: any[]) => listChatUserMembersMock(...a),
  };
});
vi.mock('../src/services/observed-bots-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/observed-bots-store.js')>();
  return { ...actual, listObservedBots: (...a: any[]) => listObservedMock(...a) };
});

// 可按 chatId 注入来源 DM 撤销失败（故障注入），其余调用走真实实现。
const revokeFailChat = vi.hoisted(() => ({ chatId: '', reason: 'would_open_bot' }));
vi.mock('../src/services/grant-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/grant-store.js')>();
  return {
    ...actual,
    revokeGrant: vi.fn(async (...args: Parameters<typeof actual.revokeGrant>) => {
      const [, chatId] = args;
      if (revokeFailChat.chatId && chatId === revokeFailChat.chatId) {
        return { ok: false as const, reason: revokeFailChat.reason };
      }
      return actual.revokeGrant(...args);
    }),
  };
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGrantTarget, parseGrantTargets, parseGrantQuota, tryHandleGrantCommand, isGrantTargetOnly, formatGrantListSummary, _resetGrantExecutionForTest } from '../src/im/lark/grant-command.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { maybeSendGrantRequestCard, evaluateTalk } from '../src/im/lark/event-dispatcher.js';
import { registerBot, getBot, loadBotConfigs } from '../src/bot-registry.js';
import { addChatGrant, addGlobalGrant, addAllowedChatGroup } from '../src/services/grant-store.js';
import { initSessionGroups, registerSessionGroup } from '../src/services/session-groups-store.js';
import { MAX_GRANT_QUOTA } from '../src/services/grant-policy.js';
import { LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES } from '../src/im/lark/card-text-fallback.js';
import { t } from '../src/i18n/index.js';
import * as pending from '../src/im/lark/grant-pending.js';
import { hasTriggeredMessage, _resetCacheForTest as resetTriggered } from '../src/services/triggered-message-store.js';

let executionDataDir: string;
beforeEach(() => {
  executionDataDir = mkdtempSync(join(tmpdir(), 'botmux-grant-execution-'));
  vi.stubEnv('SESSION_DATA_DIR', executionDataDir);
  replyMock.mockReset().mockResolvedValue('om_reply');
  getUserProfileMock.mockReset().mockResolvedValue(null);
  findChatUserMemberMock.mockReset().mockResolvedValue(null);
  listChatUserMembersMock.mockReset().mockResolvedValue([]);
  listObservedMock.mockReset().mockReturnValue([]);
  revokeFailChat.chatId = '';
  revokeFailChat.reason = 'would_open_bot';
  resetTriggered();
  _resetGrantExecutionForTest();
});
afterEach(() => {
  resetTriggered();
  _resetGrantExecutionForTest();
  vi.unstubAllEnvs();
  rmSync(executionDataDir, { recursive: true, force: true });
});

function findCardCallbackValue(card: any, action: string): any {
  const visit = (node: any): any => {
    if (node?.behaviors?.[0]?.value?.action === action) return node.behaviors[0].value;
    if (node?.value?.action === action) return node.value;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = visit(child);
        if (found) return found;
      }
    } else if (node && typeof node === 'object') {
      for (const child of Object.values(node)) {
        const found = visit(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  return visit(card);
}

function findCardNode(card: any, predicate: (node: any) => boolean): any {
  if (predicate(card)) return card;
  if (Array.isArray(card)) {
    for (const child of card) {
      const found = findCardNode(child, predicate);
      if (found) return found;
    }
  } else if (card && typeof card === 'object') {
    for (const child of Object.values(card)) {
      const found = findCardNode(child, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

describe('parseGrantTarget', () => {
  it('extracts first non-bot human mention', () => {
    const msg = { mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
      { key: '@_user_2', id: { open_id: 'ou_g' }, name: '张三' },
    ] };
    expect(parseGrantTarget(msg, 'ou_bot')).toEqual({ openId: 'ou_g', name: '张三' });
  });

  it('returns undefined when only the bot itself is mentioned', () => {
    expect(parseGrantTarget({ mentions: [{ id: { open_id: 'ou_bot' }, name: 'Claude' }] }, 'ou_bot')).toBeUndefined();
  });

  it('returns undefined when no mentions', () => {
    expect(parseGrantTarget({ mentions: [] }, 'ou_bot')).toBeUndefined();
    expect(parseGrantTarget({}, 'ou_bot')).toBeUndefined();
  });

  it('falls back to open_id as name when name missing', () => {
    expect(parseGrantTarget({ mentions: [{ id: { open_id: 'ou_x' } }] }, 'ou_bot')).toEqual({ openId: 'ou_x', name: 'ou_x' });
  });
});

describe('parseGrantQuota', () => {
  const m = [{ name: '张三' }];
  it('parses a trailing positive integer after stripping the @mention', () => {
    expect(parseGrantQuota('/grant @张三 5', m)).toEqual({ ok: true, quota: 5 });
  });
  it('no number → ok with undefined quota', () => {
    expect(parseGrantQuota('/grant @张三', m)).toEqual({ ok: true, quota: undefined });
  });
  it('handles mention names containing spaces', () => {
    expect(parseGrantQuota('/grant @张 三 7', [{ name: '张 三' }])).toEqual({ ok: true, quota: 7 });
  });
  it('rejects 0 / negative / decimal / non-numeric / extra tail', () => {
    expect(parseGrantQuota('/grant @张三 0', m)).toEqual({ ok: false });
    expect(parseGrantQuota('/grant @张三 -1', m)).toEqual({ ok: false });
    expect(parseGrantQuota('/grant @张三 2.5', m)).toEqual({ ok: false });
    expect(parseGrantQuota('/grant @张三 abc', m)).toEqual({ ok: false });
    expect(parseGrantQuota('/grant @张三 5 oops', m)).toEqual({ ok: false });
  });
  it('allows MAX_GRANT_QUOTA and rejects explicit quotas above it as out_of_range', () => {
    expect(parseGrantQuota(`/grant @张三 ${MAX_GRANT_QUOTA}`, m)).toEqual({ ok: true, quota: MAX_GRANT_QUOTA });
    expect(parseGrantQuota(`/grant @张三 ${MAX_GRANT_QUOTA + 1}`, m)).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parseGrantQuota(`/grant @张三 ${MAX_GRANT_QUOTA * 5}`, m)).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parseGrantQuota('/grant @张三 999999999999999999999', m)).toEqual({ ok: false, reason: 'out_of_range' });
  });
});

describe('parseGrantTargets (multi)', () => {
  it('returns all non-bot mentions, in order, deduped by open_id', () => {
    const msg = { mentions: [
      { id: { open_id: 'ou_bot' }, name: 'Claude' },
      { id: { open_id: 'ou_a' }, name: '张三' },
      { id: { open_id: 'ou_b' }, name: '李四' },
      { id: { open_id: 'ou_a' }, name: '张三再次' },   // dup → dropped
    ] };
    expect(parseGrantTargets(msg, 'ou_bot')).toEqual([
      { openId: 'ou_a', name: '张三' },
      { openId: 'ou_b', name: '李四' },
    ]);
  });

  it('empty when only the bot is mentioned', () => {
    expect(parseGrantTargets({ mentions: [{ id: { open_id: 'ou_bot' }, name: 'Claude' }] }, 'ou_bot')).toEqual([]);
  });

  // REST string-form mention.id ("ou_xxx" + id_type) must parse identically to
  // the WS object form — grant is security-sensitive, so a shape change must not
  // mis-identify the target (or fail to exclude the operator bot itself).
  it('parses REST string-form mention.id, still excluding the bot', () => {
    const msg = { mentions: [
      { id: 'ou_bot', id_type: 'open_id', name: 'Claude' },
      { id: 'ou_a', id_type: 'open_id', name: '张三' },
    ] };
    expect(parseGrantTargets(msg, 'ou_bot')).toEqual([{ openId: 'ou_a', name: '张三' }]);
  });

  // post 形态 mentions 为空 → 回退到 inline `at` 节点解析（否则误判成裸 /grant）。
  it('post fallback: parses non-bot at-nodes when mentions empty', () => {
    const postMsg = {
      content: JSON.stringify({ zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: 'ou_t', user_name: '张三' },
      ]] } }),
      mentions: [],
    };
    expect(parseGrantTargets(postMsg, 'ou_bot')).toEqual([{ openId: 'ou_t', name: '张三' }]);
  });

  // 实测回归：飞书 post 的 at.user_id 是占位 key（@_user_N），真实 open_id 只在 mentions 里。
  // 曾把占位 key 当身份写进全局授权（卡片显示成功、真实 bot 匹配不上）。
  it('post: maps placeholder at.user_id to the real open_id via mentions key', () => {
    const postMsg = {
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
        { tag: 'at', user_id: '@_user_3', user_name: '无映射' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', id: { open_id: 'ou_t' }, name: '张三' },
      ],
    };
    expect(parseGrantTargets(postMsg, 'ou_bot')).toEqual([{ openId: 'ou_t', name: '张三' }]);
  });

  it('post fallback: bare /grant (only the bot @ed) → empty (whole-chat)', () => {
    const barePost = {
      content: JSON.stringify({ zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
        { tag: 'text', text: ' /grant' },
      ]] } }),
      mentions: [],
    };
    expect(parseGrantTargets(barePost, 'ou_bot')).toEqual([]);
  });

  // ── 位置过滤：命令词之前的 @ 是「点名操作 bot」，不是 grantee（实测 bug 回归）─────────
  // `@Claude @Codex /grant`（两 bot 都前导 @、命令后无目标）：每个 daemon 都不该把「另一个 bot」
  // 当成 grantee，否则两 bot 互相授权。
  it('text: co-addressed operator bot BEFORE /grant is NOT a target (no mutual grant)', () => {
    // 从 Claude(ou_bot) 这个 daemon 看：自己 + Codex 都在命令词之前 → 0 个目标。
    const msg = {
      content: JSON.stringify({ text: '@_user_1 @_user_2 /grant' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },   // 本 bot（前导）
        { key: '@_user_2', id: { open_id: 'ou_codex' }, name: 'Codex' },  // 另一操作 bot（前导）
      ],
    };
    expect(parseGrantTargets(msg, 'ou_bot')).toEqual([]);
  });

  it('text: only mentions AFTER /grant count as targets; leading operator dropped', () => {
    const msg = {
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2 @_user_3' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'OperatorBot' },  // 前导操作 bot → 剔除
        { key: '@_user_2', id: { open_id: 'ou_a' }, name: '张三' },
        { key: '@_user_3', id: { open_id: 'ou_b' }, name: '李四' },
      ],
    };
    expect(parseGrantTargets(msg, 'ou_bot')).toEqual([
      { openId: 'ou_a', name: '张三' },
      { openId: 'ou_b', name: '李四' },
    ]);
  });

  it('text: key-prefix collision (@_user_1 leading vs @_user_10 trailing) resolved by position', () => {
    const msg = {
      content: JSON.stringify({ text: '@_user_10 /grant @_user_1' }),
      mentions: [
        { key: '@_user_10', id: { open_id: 'ou_op' }, name: 'OperatorBot' },  // 前导 → 剔除
        { key: '@_user_1', id: { open_id: 'ou_a' }, name: '张三' },           // 命令后 → 目标
      ],
    };
    expect(parseGrantTargets(msg, 'ou_bot')).toEqual([{ openId: 'ou_a', name: '张三' }]);
  });

  it('post: co-addressed operator bot BEFORE /grant node is NOT a target', () => {
    const postMsg = {
      content: JSON.stringify({ zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: 'Claude' },    // 本 bot（前导）
        { tag: 'at', user_id: 'ou_codex', user_name: 'Codex' },   // 另一操作 bot（前导）
        { tag: 'text', text: ' /grant' },
      ]] } }),
      mentions: [],
    };
    expect(parseGrantTargets(postMsg, 'ou_bot')).toEqual([]);
  });
});

describe('tryHandleGrantCommand (@bot /grant @user)', () => {
  function grantMessage() {
    return {
      message_id: 'om_x', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_z' }, name: '张三' },
      ],
    };
  }

  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const bot = registerBot({ larkAppId: 'b1', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
  });
  afterEach(() => vi.restoreAllMocks());

  it('owner: leading @bot is stripped, command matches → pops interactive card + opens pending', async () => {
    const handled = await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    expect(handled).toBe(true);
    // last reply is the interactive card (msgType 'interactive')
    expect(replyMock).toHaveBeenCalled();
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(content).toContain('grant_chat');           // card carries grant actions
    const grantChat = findCardCallbackValue(JSON.parse(content), 'grant_chat');
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', grantChat.nonce)).toBe(true);
    expect(pending.getPendingGrantLimits('b1', 'oc_1', 'ou_z')?.durationMs).toBe(60 * 60 * 1000);
  });

  it('contact 不可见且 mention 缺名：/grant 通过群成员补真实姓名并透传 human', async () => {
    const message: any = grantMessage();
    message.mentions[1] = { key: '@_user_2', id: { open_id: 'ou_z' }, name: 'ou_z' };
    findChatUserMemberMock.mockResolvedValue({ openId: 'ou_z', name: '群成员丙' });

    await tryHandleGrantCommand('b1', message, 'ou_owner');

    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(content).toContain('群成员丙');
    expect(content).not.toContain('**<at');
    const grantChat = findCardCallbackValue(JSON.parse(content), 'grant_chat');
    expect(grantChat.target_names).toEqual(['群成员丙']);
    expect(grantChat.target_identities).toEqual(['human']);
  });

  it('/grant @已观察到的外部 bot：纯文本名、不 @，并把 bot 事实透传到回调', async () => {
    const message: any = grantMessage();
    message.mentions[1] = { key: '@_user_2', id: { open_id: 'ou_z' }, name: 'ExternalBot' };
    listObservedMock.mockReturnValue([{ openId: 'ou_z', name: 'ExternalBot' }]);

    await tryHandleGrantCommand('b1', message, 'ou_owner');

    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(content).toContain('ExternalBot');
    expect(content).not.toContain('<at id=ou_z>');
    const grantChat = findCardCallbackValue(JSON.parse(content), 'grant_chat');
    expect(grantChat.target_names).toEqual(['ExternalBot']);
    expect(grantChat.target_identities).toEqual(['bot']);
  });

  it('uses the configured finite duration for both the /grant card and pending limits', async () => {
    getBot('b1').config.grantDefaultDurationMs = 8 * 60 * 60 * 1000;

    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');

    const [, , content] = replyMock.mock.calls.at(-1)!;
    const card = JSON.parse(content);
    const grantChat = findCardCallbackValue(card, 'grant_chat');
    const durationSelect = findCardNode(card, node => node?.tag === 'select_static' && node?.name === 'grant_duration');
    expect(durationSelect.initial_option).toBe(String(8 * 60 * 60 * 1000));
    expect(pending.getPendingGrantLimits('b1', 'oc_1', 'ou_z')).toMatchObject({
      durationMs: 8 * 60 * 60 * 1000,
    });
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', grantChat.nonce)).toBe(true);
  });

  // 接线钉：/grant 卡发出去之后才落盘，daemon 重启后 owner 照样能点；发卡失败则不落盘。
  it('card delivered → the /grant card survives a daemon restart', async () => {
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    const grantChat = findCardCallbackValue(JSON.parse(replyMock.mock.calls.at(-1)![2]), 'grant_chat');
    pending._simulateRestartForTest();
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', grantChat.nonce)).toBe(true);
  });

  it('card send failed → nothing persisted, the nonce does not survive a restart', async () => {
    replyMock.mockRejectedValueOnce(new Error('send failed'));
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    const grantChat = findCardCallbackValue(JSON.parse(replyMock.mock.calls.at(-1)![2]), 'grant_chat');
    pending._simulateRestartForTest();
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', grantChat.nonce)).toBe(false);
  });

  it('dedupes while the first send is in flight and preserves its pending nonce', async () => {
    let finishSend!: (id: string) => void;
    replyMock.mockImplementationOnce(() => new Promise<string>(resolve => { finishSend = resolve; }));
    const first = tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    try {
      await vi.waitFor(() => expect(replyMock).toHaveBeenCalledOnce());
      const value = findCardCallbackValue(JSON.parse(replyMock.mock.calls[0][2]), 'grant_chat');
      expect(await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner')).toBe(true);
      expect(replyMock).toHaveBeenCalledOnce();
      expect(pending.checkNonce('b1', 'oc_1', 'ou_z', value.nonce)).toBe(true);
    } finally {
      finishSend('om_reply');
      await first;
    }
  });

  it('较旧身份查询晚于新拒绝完成时不得重开 pending 或再发旧卡', async () => {
    let releaseOlder!: () => void;
    getUserProfileMock.mockImplementationOnce(() => new Promise(resolve => { releaseOlder = () => resolve(null); }));
    const olderMessage = { ...grantMessage(), message_id: 'om_older' };
    const newerMessage = { ...grantMessage(), message_id: 'om_newer' };
    const older = tryHandleGrantCommand('b1', olderMessage, 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(1));

    // 较新命令完成发卡并被管理员拒绝；旧命令仍卡在 contact 查询。
    await tryHandleGrantCommand('b1', newerMessage, 'ou_owner');
    const interactive = () => replyMock.mock.calls.filter(call => call[3] === 'interactive');
    expect(interactive()).toHaveLength(1);
    const newerValue = findCardCallbackValue(JSON.parse(interactive()[0]![2]), 'grant_chat');
    await handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { ...newerValue, action: 'grant_deny' } },
    } as any, { activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map() } as any, 'b1');
    expect(pending.throttleReason('b1', 'oc_1', 'ou_z')).toBe('denied');

    releaseOlder();
    await older;

    expect(pending.throttleReason('b1', 'oc_1', 'ou_z')).toBe('denied');
    expect(interactive()).toHaveLength(1);
    expect(getBot('b1').config.chatGrants).toBeUndefined();
    // 被淘汰的旧消息保留 durable 墓碑，重启后的重投也不能变成新申请。
    expect(hasTriggeredMessage('b1', 'om_older')).toBe(true);
  });

  it('较新命令已开始解析时，旧命令即使先返回也不能抢发；最终由较新命令发卡', async () => {
    let releaseOlder!: () => void;
    let releaseNewer!: () => void;
    getUserProfileMock
      .mockImplementationOnce(() => new Promise(resolve => { releaseOlder = () => resolve(null); }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseNewer = () => resolve(null); }));
    const older = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_resolution_older' }, 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(1));
    const newer = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_resolution_newer' }, 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(2));

    releaseOlder();
    await new Promise(resolve => setImmediate(resolve));
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(0);
    releaseNewer();
    await Promise.all([older, newer]);

    const cards = replyMock.mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(1);
    expect(cards[0]![1]).toBe('om_resolution_newer');
  });

  it('较新 /grant 发卡失败会按 nonce 回滚并唤醒旧 standby 补发', async () => {
    let releaseOlder!: () => void;
    getUserProfileMock.mockImplementationOnce(() => new Promise(resolve => { releaseOlder = () => resolve(null); }));
    const older = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_standby_before_send_failure' }, 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(1));
    replyMock.mockRejectedValueOnce(new Error('newer grant send failed'));
    const newer = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_newer_grant_send_failure' }, 'ou_owner');
    await newer;
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);

    releaseOlder();
    await older;

    const cards = replyMock.mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(2);
    expect(cards[1]![1]).toBe('om_standby_before_send_failure');
    const nonce = findCardCallbackValue(JSON.parse(cards[1]![2]), 'grant_chat').nonce;
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', nonce)).toBe(true);
  });

  it.each(['newer-fails-first', 'older-succeeds-first'] as const)('双 deferred 发送中旧 owner 被替换后，新 owner 失败恢复旧 nonce（%s）', async order => {
    let resolveOlderSend!: () => void;
    replyMock.mockImplementationOnce(() => new Promise<string>(resolve => { resolveOlderSend = () => resolve('om_old_send'); }));
    const older = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_older_sending' }, 'ou_owner');
    await vi.waitFor(() => expect(replyMock).toHaveBeenCalledTimes(1));
    const olderNonce = findCardCallbackValue(JSON.parse(replyMock.mock.calls[0]![2]), 'grant_chat').nonce;
    let rejectNewer!: (error: Error) => void;
    replyMock.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectNewer = reject; }));
    const newer = tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_newer_sending_fails' }, 'ou_owner');
    await vi.waitFor(() => expect(replyMock).toHaveBeenCalledTimes(2));
    const newerNonce = findCardCallbackValue(JSON.parse(replyMock.mock.calls[1]![2]), 'grant_chat').nonce;

    if (order === 'newer-fails-first') {
      rejectNewer(new Error('newer send failed'));
      await newer;
      resolveOlderSend();
      await older;
    } else {
      resolveOlderSend();
      await older;
      rejectNewer(new Error('newer send failed after older delivery'));
      await newer;
    }

    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(2);
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', olderNonce)).toBe(true);
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', newerNonce)).toBe(false);
    pending._simulateRestartForTest();
    expect(pending.checkNonce('b1', 'oc_1', 'ou_z', olderNonce)).toBe(true);
  });

  it('身份查询途中重启没有 durable 假执行记录，同消息重投可重新发卡', async () => {
    let releaseFirst!: () => void;
    getUserProfileMock.mockImplementationOnce(() => new Promise(resolve => { releaseFirst = () => resolve(null); }));
    const message = { ...grantMessage(), message_id: 'om_restart_during_lookup' };
    const first = tryHandleGrantCommand('b1', message, 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(1));

    expect(hasTriggeredMessage('b1', 'om_restart_during_lookup')).toBe(false);
    expect(pending.throttleReason('b1', 'oc_1', 'ou_z')).toBeNull();
    expect(replyMock).not.toHaveBeenCalled();

    // 模拟进程退出：内存执行代次消失；pending/triggered 只保留已落盘内容（此处为空）。
    pending._simulateRestartForTest();
    resetTriggered();
    _resetGrantExecutionForTest();

    await tryHandleGrantCommand('b1', message, 'ou_owner');
    expect(getUserProfileMock).toHaveBeenCalledTimes(2);
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(pending.throttleReason('b1', 'oc_1', 'ou_z')).toBe('pending');
    expect(hasTriggeredMessage('b1', 'om_restart_during_lookup')).toBe(true);

    // 测试里旧 Promise 需要显式收尾；真实旧进程已退出，不可能继续执行到这一步。
    releaseFirst();
    await first;
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });

  it('keeps the execution claim after a cache reload and an uncertain send failure', async () => {
    replyMock.mockRejectedValueOnce(new Error('response lost after send'));
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    resetTriggered();
    expect(hasTriggeredMessage('b1', 'om_x')).toBe(true);
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    expect(replyMock).toHaveBeenCalledOnce();
  });

  it('allows a distinct command and keeps execution claims scoped to each app', async () => {
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    await tryHandleGrantCommand('b1', { ...grantMessage(), message_id: 'om_next' }, 'ou_owner');
    const secondBot = registerBot({ larkAppId: 'b_other', larkAppSecret: 's', cliId: 'codex', allowedUsers: ['ou_owner'] });
    secondBot.botOpenId = 'ou_bot';
    secondBot.resolvedAllowedUsers = ['ou_owner'];
    await tryHandleGrantCommand('b_other', grantMessage(), 'ou_owner');
    expect(replyMock).toHaveBeenCalledTimes(3);
  });

  it('does not consume invalid input before the owner corrects it', async () => {
    const invalid = { ...grantMessage(), content: JSON.stringify({ text: '@_user_1 /grant @_user_2 -1' }) };
    await tryHandleGrantCommand('b1', invalid, 'ou_owner');
    expect(hasTriggeredMessage('b1', 'om_x')).toBe(false);
    await tryHandleGrantCommand('b1', grantMessage(), 'ou_owner');
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });

  it('rejects explicit quota above MAX_GRANT_QUOTA instead of clamping', async () => {
    const overflow = { ...grantMessage(), message_id: 'om_overflow', content: JSON.stringify({ text: `@_user_1 /grant @_user_2 ${MAX_GRANT_QUOTA * 5}` }) };
    const handled = await tryHandleGrantCommand('b1', overflow, 'ou_owner');
    expect(handled).toBe(true);
    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(0);
    expect(pending.throttleReason('b1', 'oc_1', 'ou_z')).toBeNull();
    expect(hasTriggeredMessage('b1', 'om_overflow')).toBe(false);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(content).toBe(t('cmd.grant.quota_out_of_range', { max: MAX_GRANT_QUOTA }, 'zh'));

    // The exact boundary is allowed and pops a card with that quota.
    const boundary = { ...grantMessage(), message_id: 'om_boundary', content: JSON.stringify({ text: `@_user_1 /grant @_user_2 ${MAX_GRANT_QUOTA}` }) };
    await tryHandleGrantCommand('b1', boundary, 'ou_owner');
    const cardCall = replyMock.mock.calls.filter(call => call[3] === 'interactive').at(-1);
    expect(cardCall).toBeTruthy();
    expect(pending.getPendingGrantLimits('b1', 'oc_1', 'ou_z')?.quota).toBe(MAX_GRANT_QUOTA);
  });

  it('non-admin: replies owner_only, no card', async () => {
    const handled = await tryHandleGrantCommand('b1', grantMessage(), 'ou_intruder');
    expect(handled).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');  // text reply, not a card
    expect(content).toContain('管理员');                // owner_only message text
  });

  it('co-owner: can also execute /grant and card reflects co-owner', async () => {
    const bot = getBot('b1');
    bot.resolvedAllowedUsers = ['ou_owner', 'ou_coowner'];
    const handled = await tryHandleGrantCommand('b1', grantMessage(), 'ou_coowner');
    expect(handled).toBe(true);
    const [, , cardStr, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    const card = JSON.parse(cardStr);
    expect(card.body.elements[0].content).toContain('ou_coowner');
  });

  it('unrelated message is not intercepted', async () => {
    const msg = { message_id: 'om_y', chat_id: 'oc_1', content: JSON.stringify({ text: '@_user_1 帮我看下代码' }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' }] };
    expect(await tryHandleGrantCommand('b1', msg, 'ou_owner')).toBe(false);
  });
});

describe('tryHandleGrantCommand multi-target (@bot /grant @a @b)', () => {
  function multiGrantMsg() {
    return {
      message_id: 'om_m', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2 @_user_3' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_a' }, name: '张三' },
        { key: '@_user_3', id: { open_id: 'ou_b' }, name: '李四' },
      ],
    };
  }

  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const bot = registerBot({ larkAppId: 'bm', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
  });
  afterEach(() => vi.restoreAllMocks());

  it('owner: pops ONE card listing both targets, both pending under one shared nonce', async () => {
    const handled = await tryHandleGrantCommand('bm', multiGrantMsg(), 'ou_owner');
    expect(handled).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(content).toContain('张三');
    expect(content).toContain('李四');
    const grantChat = findCardCallbackValue(JSON.parse(content), 'grant_chat');
    expect(grantChat.target_open_ids).toEqual(['ou_a', 'ou_b']);
    // one shared nonce validates every target
    expect(pending.checkNonce('bm', 'oc_1', 'ou_a', grantChat.nonce)).toBe(true);
    expect(pending.checkNonce('bm', 'oc_1', 'ou_b', grantChat.nonce)).toBe(true);
  });

  it('多目标旧卡与任一目标的自助新拒绝相交时，整张旧卡放弃且不缩减目标', async () => {
    let releaseOlder!: () => void;
    getUserProfileMock.mockImplementationOnce(() => new Promise(resolve => { releaseOlder = () => resolve(null); }));
    const older = tryHandleGrantCommand('bm', multiGrantMsg(), 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(2));

    const message = { message_id: 'om_overlap_self', chat_id: 'oc_1', chat_type: 'group' };
    const event = { message, sender: { sender_id: { open_id: 'ou_a' }, sender_type: 'app' } };
    await maybeSendGrantRequestCard('bm', message, 'oc_1', 'ou_a', event);
    const card = replyMock.mock.calls.filter(call => call[3] === 'interactive').at(-1)!;
    const value = findCardCallbackValue(JSON.parse(card[2]), 'grant_deny');
    await handleCardAction({
      operator: { open_id: 'ou_owner' }, action: { value: { ...value, action: 'grant_deny' } },
    } as any, { activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map() } as any, 'bm');
    expect(pending.throttleReason('bm', 'oc_1', 'ou_a')).toBe('denied');

    releaseOlder();
    await older;

    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(pending.throttleReason('bm', 'oc_1', 'ou_a')).toBe('denied');
    expect(pending.throttleReason('bm', 'oc_1', 'ou_b')).toBeNull();
  });

  it('较新单目标自助卡送达使批次退休时，明确回执仍未覆盖的其它目标', async () => {
    let releaseOlder!: () => void;
    getUserProfileMock.mockImplementationOnce(() => new Promise(resolve => { releaseOlder = () => resolve(null); }));
    const older = tryHandleGrantCommand('bm', multiGrantMsg(), 'ou_owner');
    await vi.waitFor(() => expect(getUserProfileMock).toHaveBeenCalledTimes(2));
    const message = { message_id: 'om_overlap_self_delivered', chat_id: 'oc_1', chat_type: 'group' };
    const event = { message, sender: { sender_id: { open_id: 'ou_a' }, sender_type: 'app' } };
    await maybeSendGrantRequestCard('bm', message, 'oc_1', 'ou_a', event);

    releaseOlder();
    await older;

    expect(replyMock.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    const warning = replyMock.mock.calls.find(call => call[1] === 'om_m' && call[3] !== 'interactive');
    expect(warning).toBeTruthy();
    expect(String(warning?.[2])).toContain('李四');
    expect(pending.throttleReason('bm', 'oc_1', 'ou_b')).toBeNull();
  });
});

describe('isGrantTargetOnly (text + post shapes)', () => {
  const textMsg = (text: string, mentions: any[]) => ({ content: JSON.stringify({ text }), mentions });

  it('text: bot @ after /grant → target only (true)', () => {
    const m = textMsg('@_user_1 /grant @_user_2', [
      { key: '@_user_1', id: { open_id: 'ou_op' } },
      { key: '@_user_2', id: { open_id: 'ou_bot' } },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(true);
  });

  it('text: bot @ before /grant (leading operator) → not target (false)', () => {
    const m = textMsg('@_user_1 /grant @_user_2', [
      { key: '@_user_1', id: { open_id: 'ou_bot' } },
      { key: '@_user_2', id: { open_id: 'ou_z' } },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(false);
  });

  it('text: bare /grant with no target mention of bot → false', () => {
    const m = textMsg('@_user_1 /grant', [{ key: '@_user_1', id: { open_id: 'ou_bot' } }]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(false);
  });

  it('text: key-prefix collision — @_user_10 operator, @_user_1 is the target bot → true', () => {
    // indexOf('@_user_1') would wrongly hit '@_user_10' at pos 0; exact-token boundary fixes it.
    const m = textMsg('@_user_10 /grant @_user_1', [
      { key: '@_user_10', id: { open_id: 'ou_op' } },
      { key: '@_user_1', id: { open_id: 'ou_bot' } },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(true);
  });

  it('text: key-prefix collision — @_user_1 operator, @_user_10 is the target bot → true', () => {
    const m = textMsg('@_user_1 /grant @_user_10', [
      { key: '@_user_1', id: { open_id: 'ou_op' } },
      { key: '@_user_10', id: { open_id: 'ou_bot' } },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(true);
  });

  // post 形态：@ 是独立 `at` 节点（不在 text 里），mentions 可能为空 —— guard 仍须兜住。
  const postMsg = (nodes: any[]) => ({ content: JSON.stringify({ zh_cn: { content: [nodes] } }), mentions: [] });

  it('post: at(bot) after /grant text node → target only (true)', () => {
    const m = postMsg([
      { tag: 'at', user_id: 'ou_op', user_name: 'Claude' },
      { tag: 'text', text: ' /grant ' },
      { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(true);
  });

  it('post: at(bot) before /grant (leading operator) → not target (false)', () => {
    const m = postMsg([
      { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
      { tag: 'text', text: ' /grant ' },
      { tag: 'at', user_id: 'ou_z', user_name: '张三' },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(false);
  });

  it('post: no command keyword → false', () => {
    const m = postMsg([
      { tag: 'at', user_id: 'ou_op' },
      { tag: 'text', text: ' 帮我看下 ' },
      { tag: 'at', user_id: 'ou_bot' },
    ]);
    expect(isGrantTargetOnly(m, 'ou_bot')).toBe(false);
  });

  it('malformed / missing content / missing botOpenId → false', () => {
    expect(isGrantTargetOnly({ content: 'not json' }, 'ou_bot')).toBe(false);
    expect(isGrantTargetOnly({}, 'ou_bot')).toBe(false);
    expect(isGrantTargetOnly(textMsg('@_user_1 /grant @_user_2', []), undefined)).toBe(false);
  });
});

// 多 bot 群里把「另一个 bot」当 /grant 目标授权：`@OperatorBot /grant @ThisBot`。
// 目标 bot 的 daemon 也会收到这条消息（它被 @ 了），但它只是【目标】、不是被点名执行
// 命令的操作 bot——必须静默放手：不回 owner_only、不误判成裸 /grant 给整群开授权。
describe('tryHandleGrantCommand bot-as-target (@operator /grant @thisBot)', () => {
  // 本 daemon 的 bot = ou_bot，但它作为 /grant 的【目标】出现在命令词之后；
  // 前导 @ 的是另一个操作 bot ou_op。
  function targetBotMsg() {
    return {
      message_id: 'om_tb', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'Claude' },   // 操作 bot（前导 @）
        { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'Codex' },   // 本 bot，作为目标
      ],
    };
  }

  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const bot = registerBot({ larkAppId: 'btb', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.config.allowedChatGroups = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it('owner sender: swallows silently — no card, no whole-chat grant', async () => {
    const handled = await tryHandleGrantCommand('btb', targetBotMsg(), 'ou_owner');
    expect(handled).toBe(true);                                  // intercepted, not fed to CLI
    expect(replyMock).not.toHaveBeenCalled();                    // no card, no reply
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);  // chat NOT opened
  });

  it('non-owner sender: does NOT reply "仅 owner 可使用 /grant"', async () => {
    const handled = await tryHandleGrantCommand('btb', targetBotMsg(), 'ou_intruder');
    expect(handled).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();                    // the reported spurious owner_only must not fire
  });

  it('post shape, non-owner sender: still swallows silently (no owner_only)', async () => {
    // 富文本形态 `@OperatorBot /grant @ThisBot`，mentions 为空、@ 在 post 的 at 节点里。
    const postMsg = {
      message_id: 'om_ptb', chat_id: 'oc_1',
      content: JSON.stringify({ zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_op', user_name: 'Claude' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
      ]] } }),
      mentions: [],
    };
    const handled = await tryHandleGrantCommand('btb', postMsg, 'ou_intruder');
    expect(handled).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('post shape, owner sender, this bot IS operator: pops card for target, whole-chat NOT opened', async () => {
    // `@ThisBot /grant @TargetBot` 富文本：ou_bot 是前导操作 bot，ou_target 是目标。
    const opPostMsg = {
      message_id: 'om_pop', chat_id: 'oc_1',
      content: JSON.stringify({ zh_cn: { content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: 'ou_target', user_name: '张三' },
      ]] } }),
      mentions: [],
    };
    const handled = await tryHandleGrantCommand('btb', opPostMsg, 'ou_owner');
    expect(handled).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');                        // 弹授权卡，不是整群授权
    expect(content).toContain('张三');                           // 目标出现在卡里
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);  // 整群授权未被误触
  });

  // 实测回归：飞书 post 的 at.user_id 是占位 key，真实身份只在 mentions 里（按 key 映射）。
  it('post placeholder: this bot as target (owner sender) → silent, whole-chat NOT opened', async () => {
    const msg = {
      message_id: 'om_pph', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Claude' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: 'Codex' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'Codex' },
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('post placeholder: this bot as app_id target → silent, whole-chat NOT opened', async () => {
    const msg = {
      message_id: 'om_ppa', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Claude' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: 'Codex' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'Claude' },
        { key: '@_user_2', id: 'btb', id_type: 'app_id', name: 'Codex' },
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('post placeholder: operator with unmapped trailing target → usage, whole-chat NOT opened', async () => {
    const msg = {
      message_id: 'om_ppu', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
      ]] }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' }],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);
    const [, , content, msgType] = replyMock.mock.calls.at(-1) ?? [];
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(String(content ?? '')).not.toContain('已授权本群所有成员');
  });

  it('post placeholder: operator with mapped target → card carries the real open_id', async () => {
    const msg = {
      message_id: 'om_ppm', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', id: { open_id: 'ou_t' }, name: '张三' },
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_open_ids).toEqual(['ou_t']);
  });

  it('post placeholder: one mapped + one unmapped target → whole command fails closed, no card for the mapped one', async () => {
    const msg = {
      message_id: 'om_ppmix', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
        { tag: 'at', user_id: '@_user_9', user_name: '无映射' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', id: { open_id: 'ou_t' }, name: '张三' },
        // @_user_9 故意缺失
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    // 不弹授权卡（否则已解析的 ou_t 会被单独授权，未解析目标被静默丢弃）。
    const cardCalls = replyMock.mock.calls.filter(c => c[3] === 'interactive');
    expect(cardCalls).toHaveLength(0);
    const [, , content, msgType] = replyMock.mock.calls.at(-1) ?? [];
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(String(content ?? '')).not.toContain('已授权本群所有成员');
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('post placeholder: dual open_id+app_id target → open_id remains grant subject, appId confirms bot identity', async () => {
    const msg = {
      message_id: 'om_ppdual', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: 'Codex' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', id: { open_id: 'ou_scoped', app_id: 'cli_real' }, name: 'Codex' },
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_open_ids).toEqual(['ou_scoped']);
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_identities).toEqual(['bot']);
  });

  it('post placeholder: normalized top-level openId mention resolves to card (not false unresolved)', async () => {
    const msg = {
      message_id: 'om_pptop', chat_id: 'oc_1',
      content: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
        { tag: 'text', text: ' /grant ' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', openId: 'ou_top', name: '张三' },
      ],
    };
    expect(await tryHandleGrantCommand('btb', msg, 'ou_owner')).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_open_ids).toEqual(['ou_top']);
  });

  it('still pops a card when this bot IS the leading operator (regression guard)', async () => {
    // @ThisBot /grant @someone → ou_bot is the operator, ou_z is the human target.
    const opMsg = {
      message_id: 'om_op', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },  // 本 bot 是操作 bot
        { key: '@_user_2', id: { open_id: 'ou_z' }, name: '张三' },
      ],
    };
    const handled = await tryHandleGrantCommand('btb', opMsg, 'ou_owner');
    expect(handled).toBe(true);
    const [, , , msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');                         // card still pops for the operator
  });

  // 本 bot 以 **app_id 形态**（larkAppId=btb）作为目标出现在命令词后。这是协作 bot 被 @
  // 的常见形态。修复前 guard 只认 open_id → 漏判 → parseGrantTargets 的 .filter(openId)
  // 把 app_id-only 自身剔空 → targets 空 → 误走整群授权分支（提权，codex 警告的失败模式）。
  it('owner sender, this bot @ed as app_id after /grant → silent, whole-chat NOT opened', async () => {
    const appIdTargetMsg = {
      message_id: 'om_aid', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'Claude' },      // 操作 bot（前导 @）
        { key: '@_user_2', id: 'btb', id_type: 'app_id', name: 'Codex' },   // 本 bot，app_id 形态目标
      ],
    };
    const handled = await tryHandleGrantCommand('btb', appIdTargetMsg, 'ou_owner');
    expect(handled).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);   // 整群授权绝不被误开
  });

  // OPERATOR 视角（codex delta-3）：本 bot 是**前导** operator（命令前），尾部目标是**别的**
  // app_id-only bot。parseGrantTargets 的 .filter 会把 app_id-only 目标剔空 → targets 空 →
  // 若据此走裸 /grant 整群授权 = 提权（owner 本意授权某 bot，误对全群开放 talk）。必须 fail
  // closed：hasAnyTargetMention 识别「命令后有目标只是不可按 open_id 授权」→ 回 usage、不开整群。
  it('owner sender, this bot is OPERATOR + tail target is another app_id-only bot → fail closed, whole-chat NOT opened', async () => {
    const opWithAppIdTarget = {
      message_id: 'om_opa', chat_id: 'oc_1',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },          // 本 bot = 前导 operator
        { key: '@_user_2', id: 'cli_other', id_type: 'app_id', name: 'Other' }, // 别的 bot，app_id-only，尾部目标
      ],
    };
    const handled = await tryHandleGrantCommand('btb', opWithAppIdTarget, 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('btb').config.allowedChatGroups ?? []).toEqual([]);   // 绝不因目标被剔空而误开整群
    // 且不是静默：应回 usage 明确「不按 app_id 授权」，不能与真正裸 /grant 等价。
    const [, , content, msgType] = replyMock.mock.calls.at(-1) ?? [];
    expect(msgType ?? 'text').not.toBe('interactive');   // 不是授权卡
    expect(String(content ?? '')).not.toContain('已授权本群所有成员');   // 绝不是整群授权回执
  });
});

describe('tryHandleGrantCommand two bots co-addressed (@Claude @Codex /grant)', () => {
  // 实测 bug：`@Claude @Codex /grant`（两 bot 都在命令词之前、命令后无目标）。从本 bot=ou_bot
  // 的 daemon 看，另一个 bot 在命令词之前 = 操作 bot 点名，不是 grantee → 绝不能弹「授权对方 bot」
  // 的卡（那会导致两 bot 互相授权 + 唤醒对方拉空会话）。命令后无目标 → 落进裸 /grant 整群分支。
  function coAddressedMsg() {
    return {
      message_id: 'om_co', chat_id: 'oc_room',
      content: JSON.stringify({ text: '@_user_1 @_user_2 /grant' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },    // 本 bot（前导）
        { key: '@_user_2', id: { open_id: 'ou_codex' }, name: 'Codex' },   // 另一操作 bot（前导）
      ],
    };
  }

  let configPath: string;
  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-grant-co-'));
    configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    process.env.SESSION_DATA_DIR = dir; // isolate allowedUsers sidecar (revokeGrant writes it)
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: 'bco', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] },
    ], null, 2), 'utf-8');
    loadBotConfigs().forEach(c => registerBot(c));
    const bot = getBot('bco');
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
  });
  afterEach(() => { delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR; vi.restoreAllMocks(); });

  it('owner: does NOT grant the other bot — no per-target card, no chatGrants entry', async () => {
    const handled = await tryHandleGrantCommand('bco', coAddressedMsg(), 'ou_owner');
    expect(handled).toBe(true);
    // 没有针对「另一个 bot」开 pending（互相授权的核心症状）→ pending 表为空。
    expect(pending._tableSizeForTest()).toBe(0);
    // 对方 bot 绝不被写进 chatGrants（互相授权的落库症状）。
    expect(getBot('bco').config.chatGrants?.['oc_room'] ?? []).not.toContain('ou_codex');
    // 落进裸 /grant 整群分支：纯文本回执，不是「授权对方 bot」的授权卡。
    const [, , , msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
  });
});

describe('tryHandleGrantCommand whole-chat grant (@bot /grant, no target)', () => {
  let configPath: string;

  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-grant-cmd-'));
    configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    process.env.SESSION_DATA_DIR = dir; // isolate allowedUsers sidecar (revokeGrant writes it)
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: 'b2', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] },
    ], null, 2), 'utf-8');
    loadBotConfigs().forEach(c => registerBot(c));
    const bot = getBot('b2');
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
  });
  afterEach(() => { delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR; vi.restoreAllMocks(); });

  // only the bot is @mentioned, no human target → whole-chat grant
  const bareMsg = (text: string, chatId = 'oc_room') => ({
    message_id: 'om_b', chat_id: chatId,
    content: JSON.stringify({ text: `@_user_1 ${text}` }),
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' }],
  });

  it('owner: bare /grant opens the whole chat to talk + replies (no card)', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toEqual(['oc_room']);
    const [, , , msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
  });

  it('owner: "/grant all" is also treated as whole-chat grant', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant all'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toEqual(['oc_room']);
  });

  it('owner: "/grant 5" (forgot to @ someone) does NOT open the whole chat and guides to @-mention', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant 5'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toBeUndefined();  // 关键：绝不把"漏@的额度命令"误执行成整群开放
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(content).toBe(t('cmd.grant.missing_mention', undefined, 'zh'));
    expect(content).not.toBe(t('cmd.grant.bad_quota', { max: MAX_GRANT_QUOTA }, 'zh'));
  });

  it('owner: "/grant 张三" (plain text without native @mention) replies with @-mention guidance instead of bad_quota', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant 张三'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toBeUndefined();
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(String(content)).toBe(t('cmd.grant.missing_mention', undefined, 'zh'));
    expect(String(content)).not.toBe(t('cmd.grant.bad_quota', { max: MAX_GRANT_QUOTA }, 'zh'));
  });

  it('owner: "/grant random" (junk, no target) does NOT open the whole chat', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant random'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toBeUndefined();
    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(String(content)).not.toBe(t('cmd.grant.bad_quota', { max: MAX_GRANT_QUOTA }, 'zh'));
  });

  it('owner: "/grant list" reports empty state cleanly without opening whole chat', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant list'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toBeUndefined();
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    expect(String(content)).toContain(t('cmd.grant.list_header', undefined, 'zh'));
    expect(String(content)).toContain(t('cmd.grant.list_whole_chat_off', undefined, 'zh'));
    expect(String(content)).toContain(t('cmd.grant.list_chat_empty', undefined, 'zh'));
    expect(String(content)).toContain(t('cmd.grant.list_global_empty', undefined, 'zh'));
  });

  it('owner: "/grant list" summarizes whole-chat, active chat grants, global grants, quota & expiry, and filters expired entries', async () => {
    const now = Date.now();
    await addAllowedChatGroup('b2', 'oc_room');
    await addChatGrant('b2', 'oc_room', 'ou_active_chat', 5, now + 90 * 60_000 + 30_000);
    await addChatGrant('b2', 'oc_room', 'ou_expired_chat', 3, now - 60_000);
    await addChatGrant('b2', 'oc_room', 'ou_perm_chat');
    await addGlobalGrant('b2', 'ou_active_global', 10, now + 26 * 60 * 60_000 + 10_000);
    await addGlobalGrant('b2', 'ou_expired_global', 10, now - 1_000);
    // Simulate 2 messages already consumed for ou_active_chat and 3 for ou_active_global.
    const cfg = getBot('b2').config;
    cfg.quotaState!['chat:oc_room:ou_active_chat'] = { limit: 5, used: 2 };
    cfg.quotaState!['global:ou_active_global'] = { limit: 10, used: 3 };
    listChatUserMembersMock.mockResolvedValue([{ openId: 'ou_active_chat', name: '张三' }]);

    const handled = await tryHandleGrantCommand('b2', { ...bareMsg('/grant LIST'), message_id: 'om_list_1' }, 'ou_owner');
    expect(handled).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    const text = String(content);
    expect(text).toContain(t('cmd.grant.list_whole_chat_on', undefined, 'zh'));
    expect(text).toContain(t('cmd.grant.list_chat_header', { count: 2 }, 'zh'));
    expect(text).toContain('张三 (ou_active_chat)');
    expect(text).toContain(t('cmd.grant.list_quota_remaining', { remaining: 3, limit: 5 }, 'zh'));
    expect(text).toContain('ou_perm_chat');
    expect(text).toContain(t('cmd.grant.list_quota_unlimited', undefined, 'zh'));
    expect(text).toContain(t('cmd.grant.list_expiry_permanent', undefined, 'zh'));
    expect(text).toContain(t('cmd.grant.list_global_header', { count: 1 }, 'zh'));
    expect(text).toContain('ou_active_global');
    expect(text).toContain(t('cmd.grant.list_quota_remaining', { remaining: 7, limit: 10 }, 'zh'));
    // Expired entries must be filtered out, and no <at> pings should be emitted.
    expect(text).not.toContain('ou_expired_chat');
    expect(text).not.toContain('ou_expired_global');
    expect(text).not.toContain('<at');

    // English locale uses the same structured values through the en dictionaries.
    const enSummary = await formatGrantListSummary('b2', 'oc_room', 'en', now);
    expect(enSummary).toContain(t('cmd.grant.list_header', undefined, 'en'));
    expect(enSummary).toContain(t('cmd.grant.list_whole_chat_on', undefined, 'en'));
    expect(enSummary).toContain(t('cmd.grant.list_quota_remaining', { remaining: 3, limit: 5 }, 'en'));
    expect(enSummary).toContain(t('cmd.grant.list_quota_unlimited', undefined, 'en'));
    expect(enSummary).toContain(t('cmd.grant.list_expiry_permanent', undefined, 'en'));
    expect(enSummary).toContain(t('cmd.grant.list_quota_remaining', { remaining: 7, limit: 10 }, 'en'));
    expect(enSummary).not.toContain('ou_expired_chat');
    expect(enSummary).not.toContain('ou_expired_global');
  });

  it('session group lists only its owner inherited source-DM grant, aligned with evaluateTalk', async () => {
    const now = Date.now();
    await addChatGrant('b2', 'oc_dm_source', 'ou_member', 5, now + 60 * 60_000);
    await addChatGrant('b2', 'oc_dm_source', 'ou_other', 9, now + 60 * 60_000);
    getBot('b2').config.quotaState!['chat:oc_dm_source:ou_member'].used = 2;
    initSessionGroups('b2');
    registerSessionGroup('oc_session_source', {
      ownerOpenId: 'ou_member',
      lastSessionId: '',
      originReason: 'chatGrant',
      originQuotaKey: 'chat:oc_dm_source:ou_member',
      originChatId: 'oc_dm_source',
    });
    listChatUserMembersMock.mockResolvedValue([{ openId: 'ou_member', name: 'Member' }]);

    expect(evaluateTalk('b2', 'oc_session_source', 'ou_member', undefined, undefined, 'group'))
      .toMatchObject({ allowed: true, reason: 'chatGrant', grantChatId: 'oc_dm_source' });
    const summary = await formatGrantListSummary('b2', 'oc_session_source', 'zh', now);

    expect(summary).toContain(t('cmd.grant.list_source_dm', { target: 'Member (ou_member)' }, 'zh'));
    expect(summary).toContain(t('cmd.grant.list_quota_remaining', { remaining: 3, limit: 5 }, 'zh'));
    expect(summary).not.toContain('ou_other');
    expect(getUserProfileMock).not.toHaveBeenCalled();
  });

  it('reuses one chat roster and bounds profile lookups to global grants outside it', async () => {
    const outsideRoster = Array.from({ length: 50 }, (_, i) => `ou_global_${i}`);
    getBot('b2').config.chatGrants = { oc_room: ['ou_chat_roster', 'ou_chat_unlisted'] };
    getBot('b2').config.globalGrants = ['ou_global_roster', ...outsideRoster];
    listChatUserMembersMock.mockResolvedValue([
      { openId: 'ou_chat_roster', name: 'Chat Member' },
      { openId: 'ou_global_roster', name: 'Global Member' },
    ]);
    let active = 0;
    let maxActive = 0;
    getUserProfileMock.mockImplementation(async (_appId: string, openId: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active -= 1;
      return { name: `Profile ${openId}` };
    });

    const summary = await formatGrantListSummary('b2', 'oc_room', 'zh');

    expect(listChatUserMembersMock).toHaveBeenCalledOnce();
    expect(listChatUserMembersMock).toHaveBeenCalledWith('b2', 'oc_room');
    expect(findChatUserMemberMock).not.toHaveBeenCalled();
    expect(getUserProfileMock).toHaveBeenCalledTimes(outsideRoster.length);
    expect(getUserProfileMock.mock.calls.some(call => call[1] === 'ou_chat_unlisted')).toBe(false);
    expect(getUserProfileMock.mock.calls.some(call => call[1] === 'ou_global_roster')).toBe(false);
    expect(maxActive).toBeGreaterThan(0);
    expect(maxActive).toBeLessThan(outsideRoster.length);
    expect(summary).toContain('Chat Member (ou_chat_roster)');
    expect(summary).toContain('Global Member (ou_global_roster)');
    expect(summary).toContain(`Profile ${outsideRoster.at(-1)} (${outsideRoster.at(-1)})`);
  });

  it('degrades to bounded global profile lookups when the shared roster fails', async () => {
    getBot('b2').config.globalGrants = ['ou_global_after_roster_failure'];
    listChatUserMembersMock.mockRejectedValue(new Error('member page cap reached'));
    getUserProfileMock.mockResolvedValue({ name: 'Recovered Global' });

    const summary = await formatGrantListSummary('b2', 'oc_room', 'zh');

    expect(listChatUserMembersMock).toHaveBeenCalledOnce();
    expect(findChatUserMemberMock).not.toHaveBeenCalled();
    expect(getUserProfileMock).toHaveBeenCalledOnce();
    expect(summary).toContain('Recovered Global (ou_global_after_roster_failure)');
  });

  it('delivers a single oversized escaped Unicode row without losing text', async () => {
    const openId = 'ou_long_escaped';
    getBot('b2').config.globalGrants = [openId];
    const longName = `💡${'"\\汉'.repeat(40_000)}`;
    getUserProfileMock.mockResolvedValue({ name: longName });
    const expected = await formatGrantListSummary('b2', 'oc_room', 'zh');
    const delivered: string[] = [];
    replyMock.mockImplementation(async (_appId: string, _messageId: string, content: string) => {
      if (Buffer.byteLength(JSON.stringify({ text: content }), 'utf8') > 150 * 1024) {
        throw Object.assign(new Error('message content too long'), { code: 230025 });
      }
      delivered.push(content);
      return 'om_reply';
    });

    expect(await tryHandleGrantCommand('b2', bareMsg('/grant list'), 'ou_owner')).toBe(true);

    expect(delivered.length).toBeGreaterThan(1);
    expect(delivered.join('')).toBe(expected);
    for (const chunk of delivered) {
      expect(Buffer.byteLength(JSON.stringify({ text: chunk }), 'utf8'))
        .toBeLessThanOrEqual(LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES);
    }
  });

  it('delivers an oversized grant list as complete ordered bounded replies', async () => {
    getBot('b2').config.globalGrants = Array.from({ length: 1200 }, (_, i) => `ou_${i.toString(16).padStart(32, '0')}`);
    getUserProfileMock.mockImplementation(async () => ({ name: '这是一段用于达到飞书消息正文上限的授权用户名' }));
    const expected = await formatGrantListSummary('b2', 'oc_room', 'zh');
    expect(Buffer.byteLength(JSON.stringify({ text: expected }), 'utf8')).toBeGreaterThan(150 * 1024);
    const delivered: string[] = [];
    replyMock.mockImplementation(async (_appId: string, _messageId: string, content: string) => {
      if (Buffer.byteLength(JSON.stringify({ text: content }), 'utf8') > 150 * 1024) {
        throw Object.assign(new Error('message content too long'), { code: 230025 });
      }
      delivered.push(content);
      return 'om_reply';
    });

    expect(await tryHandleGrantCommand('b2', bareMsg('/grant list'), 'ou_owner')).toBe(true);

    expect(delivered.length).toBeGreaterThan(1);
    expect(delivered.join('')).toBe(expected);
    for (const chunk of delivered) {
      expect(Buffer.byteLength(JSON.stringify({ text: chunk }), 'utf8'))
        .toBeLessThanOrEqual(LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES);
    }
  });

  it('sends a visible sanitized notice when grant-list delivery fails', async () => {
    replyMock.mockRejectedValueOnce(Object.assign(new Error('message content too long'), { code: 230025 }));

    expect(await tryHandleGrantCommand('b2', bareMsg('/grant list'), 'ou_owner')).toBe(true);

    expect(replyMock).toHaveBeenCalledTimes(2);
    const failureNotice = String(replyMock.mock.calls.at(-1)?.[2]);
    expect(failureNotice).toBe(t('cmd.grant.list_send_failed', undefined, 'zh'));
    expect(failureNotice).not.toContain('message content too long');
  });

  it('owner: "/grant list" hides malformed-expiry grants that the talk gate rejects', async () => {
    await addChatGrant('b2', 'oc_room', 'ou_bad_chat');
    await addGlobalGrant('b2', 'ou_bad_global');
    const cfg = getBot('b2').config;
    cfg.grantExpiryState ??= {};
    cfg.grantExpiryState!['chat:oc_room:ou_bad_chat'] = { expiresAt: Number.NaN };
    cfg.grantExpiryState!['global:ou_bad_global'] = { expiresAt: Number.POSITIVE_INFINITY };

    const summary = await formatGrantListSummary('b2', 'oc_room', 'zh');
    expect(evaluateTalk('b2', 'oc_room', 'ou_bad_chat').allowed).toBe(false);
    expect(evaluateTalk('b2', 'oc_other', 'ou_bad_global').allowed).toBe(false);
    expect(summary).not.toContain('ou_bad_chat');
    expect(summary).not.toContain('ou_bad_global');
    expect(summary).not.toContain('Infinity');
  });

  it('non-owner: "/grant list" is rejected with owner_only and does not leak grants', async () => {
    await addChatGrant('b2', 'oc_room', 'ou_secret_user');
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant list'), 'ou_intruder');
    expect(handled).toBe(true);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(String(content)).toBe(t('cmd.grant.owner_only', undefined, 'zh'));
    expect(String(content)).not.toContain('ou_secret_user');
  });

  it('owner: "/grant list extra" does not open whole chat and replies with @-mention guidance', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant list extra'), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toBeUndefined();
    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(String(content)).toBe(t('cmd.grant.missing_mention', undefined, 'zh'));
  });

  it('owner: bare /revoke removes the whole-chat grant', async () => {
    await tryHandleGrantCommand('b2', bareMsg('/grant'), 'ou_owner');
    expect(getBot('b2').config.allowedChatGroups).toEqual(['oc_room']);
    const handled = await tryHandleGrantCommand('b2', { ...bareMsg('/revoke'), message_id: 'om_revoke' }, 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('owner: a rejected last-anchor whole-chat revoke returns localized guidance', async () => {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'b2', larkAppSecret: 's', cliId: 'claude-code',
      allowedUsers: [], allowedChatGroups: ['oc_room'],
    }]), 'utf-8');
    const bot = getBot('b2');
    bot.config.allowedUsers = [];
    bot.config.allowedChatGroups = ['oc_room'];
    bot.resolvedAllowedUsers = ['ou_owner'];

    expect(await tryHandleGrantCommand('b2', bareMsg('/revoke'), 'ou_owner')).toBe(true);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(content).toBe(t('cmd.revoke.chat_would_open', undefined, 'zh'));
    expect(String(content)).not.toContain('would_open_bot');
    expect(bot.config.allowedChatGroups).toEqual(['oc_room']);
  });

  it('owner: an unresolved-alias targeted revoke explains that nothing was changed', async () => {
    revokeFailChat.chatId = 'oc_room';
    revokeFailChat.reason = 'identity_unresolved';
    const msg = {
      ...bareMsg('/revoke @_user_2'),
      message_id: 'om_identity_unresolved',
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' },
        { key: '@_user_2', id: { open_id: 'ou_target' }, name: 'Target' },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg, 'ou_owner')).toBe(true);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    expect(content).toBe(t('cmd.revoke.failed', {
      reason: t('cmd.revoke.reason_identity_unresolved', undefined, 'zh'),
    }, 'zh'));
    expect(String(content)).not.toContain('identity_unresolved');
  });

  it('does not replay a whole-chat grant after a later revoke', async () => {
    await tryHandleGrantCommand('b2', bareMsg('/grant'), 'ou_owner');
    await tryHandleGrantCommand('b2', { ...bareMsg('/revoke'), message_id: 'om_revoke' }, 'ou_owner');
    await tryHandleGrantCommand('b2', bareMsg('/grant'), 'ou_owner');
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
    expect(replyMock).toHaveBeenCalledTimes(2);
  });

  it('non-owner: bare /grant is rejected, chat not opened', async () => {
    const handled = await tryHandleGrantCommand('b2', bareMsg('/grant'), 'ou_intruder');
    expect(handled).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  // /revoke @a @b：逐个撤销，合并成一条「撤销结果」清单回复（无卡片）。
  const revokeMultiMsg = (chatId = 'oc_room') => ({
    message_id: 'om_rv', chat_id: chatId,
    content: JSON.stringify({ text: '@_user_1 /revoke @_user_2 @_user_3' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
      { key: '@_user_2', id: { open_id: 'ou_a' }, name: '张三' },
      { key: '@_user_3', id: { open_id: 'ou_b' }, name: '李四' },
    ],
  });

  it('owner: /revoke @a @b removes both chat grants + replies a combined list (no card)', async () => {
    await addChatGrant('b2', 'oc_room', 'ou_a');
    await addChatGrant('b2', 'oc_room', 'ou_b');
    expect(getBot('b2').config.chatGrants).toEqual({ oc_room: ['ou_a', 'ou_b'] });

    const handled = await tryHandleGrantCommand('b2', revokeMultiMsg(), 'ou_owner');
    expect(handled).toBe(true);
    expect(getBot('b2').config.chatGrants?.oc_room ?? []).toEqual([]);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType ?? 'text').not.toBe('interactive');
    // combined list mentions both names, header present, not raw JSON
    expect(content).toContain('张三');
    expect(content).toContain('李四');
    expect(content).not.toContain('{"text"');
  });

  it('session group: /revoke owner also revokes the inherited source-DM grant, leaving others', async () => {
    await addChatGrant('b2', 'oc_dm_rv', 'ou_a', 5, Date.now() + 60_000);
    await addChatGrant('b2', 'oc_dm_rv', 'ou_other', 5, Date.now() + 60_000);
    // 群主在会话群里另有一条本群授权时，两处都应撤销，回执分别标注。
    await addChatGrant('b2', 'oc_session_rv', 'ou_a');
    initSessionGroups('b2');
    registerSessionGroup('oc_session_rv', {
      ownerOpenId: 'ou_a', lastSessionId: '', originReason: 'chatGrant',
      originQuotaKey: 'chat:oc_dm_rv:ou_a', originChatId: 'oc_dm_rv',
    });

    await tryHandleGrantCommand('b2', revokeMultiMsg('oc_session_rv'), 'ou_owner');
    expect(getBot('b2').config.chatGrants?.oc_dm_rv).toEqual(['ou_other']);
    expect(getBot('b2').config.chatGrants?.oc_session_rv ?? []).toEqual([]);
    expect(getBot('b2').config.quotaState?.['chat:oc_dm_rv:ou_a']).toBeUndefined();
    // 撤销后会话群来源口径立即拒绝该群主，回执与实际权限一致。
    expect(evaluateTalk('b2', 'oc_session_rv', 'ou_a', undefined, undefined, 'group').allowed).toBe(false);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    const receipt = String(content);
    expect(receipt).toContain(t('cmd.revoke.scope_source_chat', undefined, 'zh').trim());
    expect(receipt).toContain(t('cmd.revoke.scope_chat', undefined, 'zh').trim());
  });

  it('session group: /revoke a non-owner target never touches that user or the owner source-DM grant', async () => {
    // 来源私聊里群主 ou_a 与被撤销目标 ou_b 各有一条独立 chatGrant。
    await addChatGrant('b2', 'oc_dm_guard', 'ou_a', 5, Date.now() + 60_000);
    await addChatGrant('b2', 'oc_dm_guard', 'ou_b', 5, Date.now() + 60_000);
    initSessionGroups('b2');
    registerSessionGroup('oc_session_guard', {
      ownerOpenId: 'ou_a', lastSessionId: '', originReason: 'chatGrant',
      originQuotaKey: 'chat:oc_dm_guard:ou_a', originChatId: 'oc_dm_guard',
    });
    const msg = {
      message_id: 'om_rv_guard', chat_id: 'oc_session_guard',
      content: JSON.stringify({ text: '@_user_1 /revoke @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_b' }, name: '李四' },
      ],
    };

    await tryHandleGrantCommand('b2', msg, 'ou_owner');
    // 只允许动「群主本人继承的那一条」：群主与目标本人在来源私聊的授权都必须保留。
    expect(getBot('b2').config.chatGrants?.oc_dm_guard).toEqual(['ou_a', 'ou_b']);
    expect(getBot('b2').config.quotaState?.['chat:oc_dm_guard:ou_b']).toBeDefined();
    const [, , content] = replyMock.mock.calls.at(-1)!;
    const receipt = String(content);
    expect(receipt).toContain(t('cmd.revoke.scope_none', undefined, 'zh'));
    expect(receipt).not.toContain(t('cmd.revoke.scope_source_chat', undefined, 'zh').trim());
  });

  it('session group: /revoke owner under globalGrant origin also clears the residual source-DM chatGrant', async () => {
    // global 授权出生的群，但来源私聊里另有一条 chatGrant（global 优先级更高时被盖住）。
    await addGlobalGrant('b2', 'ou_a');
    await addChatGrant('b2', 'oc_dm_g', 'ou_a', 5, Date.now() + 60_000);
    initSessionGroups('b2');
    registerSessionGroup('oc_session_g', {
      ownerOpenId: 'ou_a', lastSessionId: '', originReason: 'globalGrant',
      originQuotaKey: 'global:ou_a', originChatId: 'oc_dm_g',
    });
    const msg = {
      message_id: 'om_rv_g', chat_id: 'oc_session_g',
      content: JSON.stringify({ text: '@_user_1 /revoke @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_a' }, name: '张三' },
      ],
    };

    await tryHandleGrantCommand('b2', msg, 'ou_owner');
    expect(getBot('b2').config.globalGrants ?? []).not.toContain('ou_a');
    // global 撤销后残留的来源 DM chatGrant 必须一并撤销，否则会立即接管放行。
    expect(getBot('b2').config.chatGrants?.oc_dm_g ?? []).toEqual([]);
    expect(getBot('b2').config.quotaState?.['chat:oc_dm_g:ou_a']).toBeUndefined();
    expect(evaluateTalk('b2', 'oc_session_g', 'ou_a', undefined, undefined, 'group').allowed).toBe(false);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    const receipt = String(content);
    expect(receipt).toContain(t('cmd.revoke.scope_global_talk', undefined, 'zh').trim());
    expect(receipt).toContain(t('cmd.revoke.scope_source_chat', undefined, 'zh').trim());
  });

  it('session group: source-DM revoke failure is reported as partial failure (single target)', async () => {
    await addChatGrant('b2', 'oc_dm_fail', 'ou_a', 5, Date.now() + 60_000);
    initSessionGroups('b2');
    registerSessionGroup('oc_session_fail', {
      ownerOpenId: 'ou_a', lastSessionId: '', originReason: 'chatGrant',
      originQuotaKey: 'chat:oc_dm_fail:ou_a', originChatId: 'oc_dm_fail',
    });
    revokeFailChat.chatId = 'oc_dm_fail';
    const msg = {
      message_id: 'om_rv_fail', chat_id: 'oc_session_fail',
      content: JSON.stringify({ text: '@_user_1 /revoke @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Claude' },
        { key: '@_user_2', id: { open_id: 'ou_a' }, name: '张三' },
      ],
    };

    await tryHandleGrantCommand('b2', msg, 'ou_owner');
    // 来源撤销失败时授权必须仍在，回执不能报「已撤销」。
    expect(getBot('b2').config.chatGrants?.oc_dm_fail).toEqual(['ou_a']);
    expect(evaluateTalk('b2', 'oc_session_fail', 'ou_a', undefined, undefined, 'group').allowed).toBe(true);
    const [, , content] = replyMock.mock.calls.at(-1)!;
    const receipt = String(content);
    expect(receipt).toContain('来源私聊授权撤销失败');
    expect(receipt).toContain(t('cmd.revoke.reason_would_open', undefined, 'zh'));
    expect(receipt).not.toContain(t('cmd.revoke.done', { name: '张三', scope: t('cmd.revoke.scope_none', undefined, 'zh') }, 'zh'));
  });

  it('session group: source-DM revoke failure is reported per target in multi-target receipt', async () => {
    await addChatGrant('b2', 'oc_dm_failm', 'ou_a', 5, Date.now() + 60_000);
    initSessionGroups('b2');
    registerSessionGroup('oc_session_failm', {
      ownerOpenId: 'ou_a', lastSessionId: '', originReason: 'chatGrant',
      originQuotaKey: 'chat:oc_dm_failm:ou_a', originChatId: 'oc_dm_failm',
    });
    revokeFailChat.chatId = 'oc_dm_failm';

    await tryHandleGrantCommand('b2', revokeMultiMsg('oc_session_failm'), 'ou_owner');
    const [, , content] = replyMock.mock.calls.at(-1)!;
    const receipt = String(content);
    expect(receipt).toContain('张三 —— 来源私聊授权撤销失败');
    expect(receipt).toContain('可能仍可发言');
    // 非群主目标 ou_b 不做来源撤销，仍走正常单行。
    expect(receipt).toContain('李四 —— 已撤销');
  });

  it('does not replay an old targeted revoke after a subsequent grant', async () => {
    await addChatGrant('b2', 'oc_room', 'ou_a');
    await tryHandleGrantCommand('b2', revokeMultiMsg(), 'ou_owner');
    await addChatGrant('b2', 'oc_room', 'ou_a');
    await tryHandleGrantCommand('b2', revokeMultiMsg(), 'ou_owner');
    expect(getBot('b2').config.chatGrants?.oc_room).toContain('ou_a');
    expect(replyMock).toHaveBeenCalledOnce();
  });
});

describe('self-target after command must not hollow into whole-chat grant (R3)', () => {
  let configPath: string;
  beforeEach(() => {
    replyMock.mockClear();
    pending._resetForTest();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-r3self-'));
    configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    process.env.SESSION_DATA_DIR = dir;
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: 'b2', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] },
    ], null, 2), 'utf-8');
    loadBotConfigs().forEach(c => registerBot(c));
    const bot = getBot('b2');
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = ['ou_owner'];
  });
  afterEach(() => { delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR; vi.restoreAllMocks(); });

  const selfSelfPost = (kind: 'grant' | 'revoke') => ({
    message_id: 'om_r3_' + kind, chat_id: 'oc_room',
    content: JSON.stringify({ title: '', content: [[
      { tag: 'at', user_id: '@_user_1', user_name: 'Codex' },
      { tag: 'text', text: ' /' + kind + ' ' },
      { tag: 'at', user_id: '@_user_2', user_name: 'Codex' },
    ]] }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
      { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'Codex' },
    ],
  });

  it('post placeholder @bot /grant @bot → usage, whole-chat NOT opened', async () => {
    expect(await tryHandleGrantCommand('b2', selfSelfPost('grant') as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
    expect(replyMock).toHaveBeenCalled();
  });

  it('post placeholder @bot /revoke @bot → usage, whole-chat NOT removed', async () => {
    await addAllowedChatGroup('b2', 'oc_room');   // 正确落盘的整群授权，供撤销路径读改
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual(['oc_room']);
    expect(await tryHandleGrantCommand('b2', selfSelfPost('revoke') as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual(['oc_room']);
    expect(replyMock).toHaveBeenCalled();
  });

  it('text form @bot /grant @bot → usage, whole-chat NOT opened', async () => {
    const msg = {
      message_id: 'om_r3_text', chat_id: 'oc_room',
      content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' },
        { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'Codex' },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('positive control: bare /grant still opens the whole chat', async () => {
    const bare = {
      message_id: 'om_r3_bare', chat_id: 'oc_room',
      content: JSON.stringify({ text: '@_user_1 /grant' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Codex' }],
    };
    expect(await tryHandleGrantCommand('b2', bare as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toEqual(['oc_room']);
  });

  // R4：富文本局部样式把命令拆到相邻 text 节点（'/gr' + 'ant '）。路由按拼接文本识别命令，
  // 三处逐节点定位却漏判 → self-self 绕过 R3 守卫开整群。统一走拼接定位后必须仍 fail closed。
  const splitSelfSelf = (kind: 'grant' | 'revoke') => ({
    message_id: 'om_r4_' + kind, chat_id: 'oc_room',
    content: JSON.stringify({ content: [[
      { tag: 'at', user_id: '@_user_1', user_name: 'Bot' },
      { tag: 'text', text: '/' + kind.slice(0, 2) },
      { tag: 'text', text: kind.slice(2) + ' ', style: ['bold'] },
      { tag: 'at', user_id: '@_user_2', user_name: 'Bot' },
    ]] }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' },
      { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'Bot' },
    ],
  });

  it('split-text self-self /grant → usage, whole-chat NOT opened', async () => {
    expect(await tryHandleGrantCommand('b2', splitSelfSelf('grant') as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('split-text self-self /revoke → usage, whole-chat NOT removed', async () => {
    await addAllowedChatGroup('b2', 'oc_room');
    expect(await tryHandleGrantCommand('b2', splitSelfSelf('revoke') as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual(['oc_room']);
  });

  it('split-text target-only (@other operator / split cmd / @this bot) → silent yield, no reply, no group', async () => {
    const msg = {
      message_id: 'om_r4_to', chat_id: 'oc_room',
      content: JSON.stringify({ content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Op' },
        { tag: 'text', text: '/gr' },
        { tag: 'text', text: 'ant ', style: ['bold'] },
        { tag: 'at', user_id: '@_user_2', user_name: 'ThisBot' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_op' }, name: 'Op' },
        { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'ThisBot' },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg as any, 'ou_owner')).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('split-text normal operator + human target → card carries the real openId', async () => {
    const msg = {
      message_id: 'om_r4_human', chat_id: 'oc_room',
      content: JSON.stringify({ content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Bot' },
        { tag: 'text', text: '/gr' },
        { tag: 'text', text: 'ant ', style: ['bold'] },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
      ]] }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' },
        { key: '@_user_2', id: { open_id: 'ou_human' }, name: '张三' },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg as any, 'ou_owner')).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_open_ids).toEqual(['ou_human']);
  });

  it('split-text bare /grant (only leading self) still opens the whole chat', async () => {
    const bare = {
      message_id: 'om_r4_bare', chat_id: 'oc_room',
      content: JSON.stringify({ content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Bot' },
        { tag: 'text', text: '/gr' },
        { tag: 'text', text: 'ant', style: ['bold'] },
      ]] }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' }],
    };
    expect(await tryHandleGrantCommand('b2', bare as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups).toEqual(['oc_room']);
  });

  // R4 加固：at 节点夹在拆分命令的两个 text 片段之间（'/gr' @Bot 'ant'）。endSeq 边界会把
  // 夹在中间的 self 漏判，仍掏空成整群；统一用命令起点 startSeq 判定「命令开始之后」。
  it('interleaved self at inside split command → usage, whole-chat NOT opened', async () => {
    const msg = {
      message_id: 'om_r5_self', chat_id: 'oc_room',
      content: JSON.stringify({ content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Bot' },
        { tag: 'text', text: '/gr' },
        { tag: 'at', user_id: '@_user_2', user_name: 'Bot' },
        { tag: 'text', text: 'ant ' },
      ]] }),
      mentions: [
        { key: '@_user_1', name: 'Bot', id: { open_id: 'ou_bot' } },
        { key: '@_user_2', name: 'Bot', id: { open_id: 'ou_bot' } },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg as any, 'ou_owner')).toBe(true);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });

  it('interleaved human at inside split command is retained as the grant target', async () => {
    const msg = {
      message_id: 'om_r5_human', chat_id: 'oc_room',
      content: JSON.stringify({ content: [[
        { tag: 'at', user_id: '@_user_1', user_name: 'Bot' },
        { tag: 'text', text: '/gr' },
        { tag: 'at', user_id: '@_user_2', user_name: '张三' },
        { tag: 'text', text: 'ant ' },
      ]] }),
      mentions: [
        { key: '@_user_1', name: 'Bot', id: { open_id: 'ou_bot' } },
        { key: '@_user_2', name: '张三', id: { open_id: 'ou_human' } },
      ],
    };
    expect(await tryHandleGrantCommand('b2', msg as any, 'ou_owner')).toBe(true);
    const [, , content, msgType] = replyMock.mock.calls.at(-1)!;
    expect(msgType).toBe('interactive');
    expect(findCardCallbackValue(JSON.parse(content), 'grant_chat').target_open_ids).toEqual(['ou_human']);
    expect(getBot('b2').config.allowedChatGroups ?? []).toEqual([]);
  });
});
