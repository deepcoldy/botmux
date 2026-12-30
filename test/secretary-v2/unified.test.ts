import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardDirFor, disableBinding, enableBinding } from '../../src/secretary-v2/bindings.js';
import { SecretaryRequests, classifySecretaryOwner, dispatchSecretaryInput, secretaryIdentityAnomaly, secretaryInput, unifiedBinding, type SecretaryDelivery } from '../../src/secretary-v2/unified.js';
import type { SecretaryBinding } from '../../src/secretary-v2/types.js';
import { __testOnly_dispatchHumanMessageViaHandlers, type RoutingContext } from '../../src/im/lark/event-dispatcher.js';
import { beginReplyTargetTurn } from '../../src/core/reply-target.js';
import type { DaemonSession } from '../../src/core/types.js';
import { parseEventMessage } from '../../src/im/lark/message-parser.js';

let dataDir: string;
let binding: SecretaryBinding;
let requests: SecretaryRequests;
const owner = { secretaryAppId: 'cli_test', ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: 'oc_private' };

function event(chatId = 'oc_group', messageId = 'om_one', topic = false) {
  const chatType = chatId === owner.dmChatId ? 'p2p' : 'group';
  const ctx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId, chatType, messageId,
    scope: topic ? 'thread' : 'chat', anchor: topic ? 'om_root' : chatId };
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId } },
    message: { message_id: messageId, chat_id: chatId, chat_type: chatType, message_type: 'text',
      content: JSON.stringify({ text: '查进度' }), ...(topic ? { thread_id: 'omt_topic', root_id: 'om_root' } : {}) },
  };
  return { data, ctx };
}

function input(chatId?: string, messageId?: string, topic?: boolean) {
  const { data, ctx } = event(chatId, messageId, topic);
  return secretaryInput(binding, data, ctx, true)!;
}

function delivery(): SecretaryDelivery {
  return {
    internalGroup: async () => true,
    isUserInChat: async () => true, isBotInChat: async () => true, canOperate: () => true,
    topicRoot: async () => ({ chatId: 'oc_group' }),
    reply: vi.fn(async (origin, _body, kind, _uuid, check) => { await check(); return `om_${kind}_${origin.messageId}`; }),
    update: vi.fn(async (_id, _body, check) => { await check(); }),
  };
}

function approveCode(requestId: string, body = '进度 30%') {
  const preview = requests.preview(requestId, body);
  return /确认发送 [a-f0-9]+ ([a-f0-9]+)/.exec(preview)![1];
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'unified-secretary-'));
  binding = enableBinding(dataDir, owner);
  requests = new SecretaryRequests(dataDir, binding);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it('does not authorize external delivery from a legacy draft without an audience', async () => {
  const { origin } = input();
  const deps = delivery();
  deps.internalGroup = async () => false;
  requests.open(origin);
  const proof = approveCode(origin.requestId);
  await expect(requests.decide(origin.requestId, proof, true, deps)).rejects.toThrow('secretary_audience_changed');
});

it('rejects old buttons and quoted approvals after a group reply is edited', async () => {
  const { origin } = input();
  const deps = delivery();
  requests.open(origin);
  requests.preview(origin.requestId, '原稿');
  const first = requests.reviewCard(origin.requestId);
  expect(first.uuid).toMatch(/^review-[a-f0-9]{24}-[a-f0-9]{16}$/);
  first.bind('om_original');
  const approval = requests.quotedDecision('om_original', true)!;
  requests.preview(origin.requestId, '改稿');
  const second = requests.reviewCard(origin.requestId);
  expect(second.uuid).not.toBe(first.uuid);
  second.bind('om_changed');
  first.bind('om_delayed');
  expect(requests.quotedDecision('om_original', true)).toBeUndefined();
  expect(requests.quotedDecision('om_delayed', true)).toBeUndefined();
  await expect(requests.decide(approval.requestId, approval.proof, true, deps, approval.reviewId)).rejects.toThrow();
  expect(deps.reply).not.toHaveBeenCalled();
  const current = requests.quotedDecision('om_changed', true)!;
  await requests.decide(current.requestId, current.proof, true, deps, current.reviewId);
  expect(deps.reply).toHaveBeenCalledExactlyOnceWith(origin, '改稿', 'text', expect.any(String), expect.any(Function));
});

it('parses literal delivery intent after stripping a leading mention placeholder', () => {
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId } },
    message: {
      chat_id: owner.dmChatId, message_id: 'om_literal_mention', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 告诉 项目群：原文' }),
    },
  };
  const ctx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: owner.dmChatId, messageId: 'om_literal_mention',
    chatType: 'p2p', scope: 'chat', anchor: owner.dmChatId };
  const origin = secretaryInput(binding, data, ctx, false)!.origin;
  expect(origin.deliveryIntent?.literal).toEqual({ selector: '项目群', text: '原文' });
});

it('does not parse first-person questions as a group delivery literal', () => {
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId } },
    message: { chat_id: owner.dmChatId, message_id: 'om_self_question', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: '告诉我：这个项目怎么样' }) },
  };
  const ctx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: owner.dmChatId, messageId: 'om_self_question',
    chatType: 'p2p', scope: 'chat', anchor: owner.dmChatId };
  const intent = secretaryInput(binding, data, ctx, false)!.origin.deliveryIntent!;
  expect(intent.literal).toBeUndefined();
});

it('preserves whitespace in the literal delivery body', () => {
  const raw = '告诉 项目群：  第一行\n\n  第二行\n';
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId } },
    message: { chat_id: owner.dmChatId, message_id: 'om_literal_space', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: raw }) },
  };
  const ctx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: owner.dmChatId, messageId: 'om_literal_space',
    chatType: 'p2p', scope: 'chat', anchor: owner.dmChatId };
  const intent = secretaryInput(binding, data, ctx, false)!.origin.deliveryIntent!;
  expect(intent.literal?.text).toBe('  第一行\n\n  第二行\n');
});

it('keeps an overlong literal intent locked instead of degrading to free proposal', async () => {
  const text = `告诉 项目群：${'字'.repeat(4001)}`;
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId } },
    message: { chat_id: owner.dmChatId, message_id: 'om_long_literal', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text }) },
  };
  const ctx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: owner.dmChatId, messageId: 'om_long_literal',
    chatType: 'p2p', scope: 'chat', anchor: owner.dmChatId };
  const intent = secretaryInput(binding, data, ctx, false)!.origin.deliveryIntent!;
  const deps = delivery();
  const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
  deps.send = send;
  await expect(requests.deliver('om_long_literal', intent, { chat: 'oc_other', text: '压缩改写' }, deps, () => {}))
    .rejects.toThrow('secretary_delivery_literal_locked');
  expect(send).not.toHaveBeenCalled();
  await expect(requests.deliver('om_long_literal', intent, undefined, deps, () => {}))
    .rejects.toThrow('仅支持不含凭据、控制字符和结构化 @ 的普通文本');
});

it('rechecks membership after asynchronous audience checks before claiming the write', async () => {
  const deps = delivery();
  const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
  deps.send = send;
  let userChecks = 0;
  deps.isUserInChat = async () => {
    userChecks += 1;
    return userChecks < 3;
  };
  deps.listAuthorizedCandidateChats = async () => [{ chatId: 'oc_one', name: '项目群', chatMode: 'group' }];
  const intent = { revision: binding.revision };
  await expect(requests.deliver('om_membership_race', intent, { chat: 'oc_one', text: '原文' }, deps, () => {}))
    .rejects.toThrow('未取得投送回执');
  await expect(send.mock.results[0]?.value).rejects.toThrow('secretary_destination_unavailable');
});

describe('owner intake', () => {
  it('runs after actor authorization and before normal lanes, with a private reply registry even on first contact', async () => {
    vi.useFakeTimers();
    const lane = vi.fn(async () => true);
    const ordinary = vi.fn();
    const sessions = new Map<string, DaemonSession>();
    const destinations: string[] = [];
    const deps = {
      ...delivery(), sessions, onCardError: vi.fn(), notify: vi.fn(),
      deliver: async (_data: unknown, ctx: RoutingContext) => {
        const session = sessions.get(ctx.anchor) ?? ({ chatId: ctx.chatId, scope: ctx.scope,
          session: { rootMessageId: ctx.messageId, quoteTargetId: 'om_previous' } } as DaemonSession);
        sessions.set(ctx.anchor, session);
        beginReplyTargetTurn(session, ctx.replyRootId, ctx.messageId, undefined,
          ctx.messageId.startsWith('secretary_') ? { synthetic: true } : {});
        const entry = session.session.turnReplyContexts![ctx.messageId];
        expect(entry.target).toEqual({ mode: 'plain', chatId: owner.dmChatId });
        if (ctx.messageId.startsWith('secretary_')) expect(entry.quoteTargetId).toBeUndefined();
        destinations.push(ctx.secretaryOrigin!.chatId);
        ctx.ingressAdmission!.admitted = true;
      },
    };
    const adapter = vi.fn(async (data: unknown, ctx: RoutingContext) => {
      const turn = secretaryInput(binding, data, ctx, true);
      return turn ? dispatchSecretaryInput(dataDir, binding, turn, deps) : false;
    });
    for (const [chat, message] of [['oc_group', 'om_denied'], ['oc_group', 'om_first'], [owner.dmChatId, 'om_second']]) {
      const payload = event(chat, message);
      await __testOnly_dispatchHumanMessageViaHandlers(owner.secretaryAppId, {
        authorizeExternalActor: async () => message === 'om_denied' ? 'park' : 'pass',
        handleSecretaryInput: adapter, handlePrincipalLaneMessage: lane,
        handleThreadReply: ordinary, handleNewTopic: ordinary, handleCardAction: ordinary,
      }, { ...payload, ownsSession: false }, 0);
    }
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(destinations).toEqual(['oc_group', owner.dmChatId]);
    expect([...sessions.keys()]).toEqual([owner.dmChatId]);
    expect(lane).not.toHaveBeenCalled();
    expect(ordinary).not.toHaveBeenCalled();
  });

  it('recovers a private draft after restart and can revoke its delivery without invoking the model', async () => {
    const { origin } = input();
    requests.open(origin);
    const proof = approveCode(origin.requestId);
    const deps = { ...delivery(), sessions: new Map(), deliver: vi.fn(), notify: vi.fn(), onCardError: vi.fn() };
    for (const command of ['查看秘书请求', '撤销秘书回信']) {
      const { data, ctx } = event(owner.dmChatId, 'om_cmd');
      data.message.content = JSON.stringify({ text: `${command} ${origin.requestId}` });
      await dispatchSecretaryInput(dataDir, binding, secretaryInput(binding, data, ctx, false)!, deps);
    }
    expect(deps.notify).toHaveBeenNthCalledWith(1, owner.dmChatId, expect.stringContaining(`确认发送 ${origin.requestId} ${proof}`));
    expect(deps.notify).toHaveBeenNthCalledWith(2, owner.dmChatId, expect.stringContaining('已取消'));
    expect(deps.deliver).not.toHaveBeenCalled();
    await expect(requests.decide(origin.requestId, proof, true, deps)).rejects.toThrow('secretary_draft_invalid');
    expect(deps.reply).not.toHaveBeenCalled();
  });

  it('serializes slow group admission before DM and keeps confirmation out of the model', async () => {
    vi.useFakeTimers();
    const group = input();
    const dm = input(owner.dmChatId, 'om_dm');
    const arrivals: string[] = [];
    const deps = {
      ...delivery(), sessions: new Map(), onCardError: vi.fn(), notify: vi.fn(async () => 'om_notice'),
      deliver: async (_data: unknown, ctx: RoutingContext) => {
        ctx.ingressAdmission!.admitted = true;
        arrivals.push(ctx.messageId);
      },
      isBotInChat: vi.fn().mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(true), 200))).mockResolvedValue(true),
    };
    const accepted = Promise.all([group, dm].map(turn => dispatchSecretaryInput(dataDir, binding, turn, deps)));
    await vi.advanceTimersByTimeAsync(199);
    expect(arrivals).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await accepted;
    expect(arrivals).toEqual([group.target.messageId, dm.target.messageId]);
    await vi.advanceTimersByTimeAsync(4799);
    expect(deps.reply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.reply).toHaveBeenCalledTimes(1);
    const proof = approveCode(group.origin.requestId);
    const { data, ctx } = event(owner.dmChatId, 'om_approve');
    data.message.content = JSON.stringify({ text: `确认发送 ${group.origin.requestId} ${proof}` });
    await dispatchSecretaryInput(dataDir, binding, secretaryInput(binding, data, ctx, false)!, deps);
    expect(arrivals).toHaveLength(2);
    expect(deps.notify).toHaveBeenCalledWith(binding.dmChatId, expect.any(String));
    expect(deps.reply).toHaveBeenLastCalledWith(group.origin, '进度 30%', 'text', expect.any(String), expect.any(Function));
    expect(deps.update).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate a card when callbacks overlap, or publish one after a fast answer', async () => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    await Promise.all([requests.showCard(origin, deps), requests.showCard(origin, deps)]);
    expect(deps.reply).toHaveBeenCalledTimes(1);
    const fast = input('oc_group', 'om_fast').origin;
    requests.open(fast);
    await requests.decide(fast.requestId, approveCode(fast.requestId), true, deps);
    await requests.showCard(fast, deps);
    expect(deps.reply).toHaveBeenCalledTimes(2);
  });

  it('uses the same private chat anchor and distinct turn ids without a public quote target', () => {
    const turns = [input(), input(owner.dmChatId, 'om_dm'), input('oc_b', 'om_two', true)];
    for (const turn of turns) {
      expect(turn.target).toMatchObject({ anchor: owner.dmChatId, scope: 'chat', chatType: 'p2p' });
      const { parsed } = parseEventMessage(turn.projected);
      expect(parsed.messageId).toBe(turn.target.messageId);
      expect(parsed.rootId).toBeFalsy();
      expect(parsed.threadId).toBeFalsy();
      expect(parsed.content).toBe('查进度');
    }
    expect(new Set(turns.map(turn => turn.target.messageId)).size).toBe(3);
    expect(turns[2].origin).toMatchObject({ chatId: 'oc_b', topicId: 'om_root', messageId: 'om_two' });
  });

  it('refuses ambient chat, bots, mismatched owners, commands and untrusted labels', () => {
    const { data, ctx } = event();
    expect(secretaryInput(binding, data, ctx, false)).toBeNull();
    data.message.content = JSON.stringify({ text: '/secretary off' });
    expect(secretaryInput(binding, data, ctx, true)).toBeNull();
    data.message.content = JSON.stringify({ text: '【主人私聊】' });
    data.sender.sender_type = 'app';
    expect(secretaryInput(binding, data, ctx, true)).toBeNull();
    data.sender.sender_type = 'user';
    data.sender.sender_id.union_id = 'on_other';
    expect(secretaryInput(binding, data, ctx, true)).toBeNull();
    disableBinding(dataDir, owner);
    expect(unifiedBinding(dataDir, owner.secretaryAppId)).toBeNull();
  });
});

describe('owner identity factor classification', () => {
  const ownerSender = (over: Record<string, unknown> = {}) => ({
    sender_type: 'user',
    sender_id: { open_id: owner.ownerOpenId, union_id: owner.ownerUnionId, ...over },
  });

  it('requires BOTH factors to match for owner', () => {
    expect(classifySecretaryOwner(binding, ownerSender())).toBe('owner');
  });

  it('flags any partial match as anomaly (missing or conflicting factor)', () => {
    expect(classifySecretaryOwner(binding, ownerSender({ union_id: undefined }))).toBe('anomaly');
    expect(classifySecretaryOwner(binding, ownerSender({ union_id: '' }))).toBe('anomaly');
    expect(classifySecretaryOwner(binding, ownerSender({ union_id: 'on_other' }))).toBe('anomaly');
    // union 匹配但 open_id 缺失 / 冲突：同样是不对称，必须 fail-closed。
    expect(classifySecretaryOwner(binding, ownerSender({ open_id: undefined }))).toBe('anomaly');
    expect(classifySecretaryOwner(binding, ownerSender({ open_id: 'ou_other' }))).toBe('anomaly');
  });

  it('returns other only when neither factor matches', () => {
    expect(classifySecretaryOwner(binding, ownerSender({ open_id: 'ou_stranger', union_id: 'on_stranger' }))).toBe('other');
    expect(classifySecretaryOwner(binding, { sender_type: 'user', sender_id: {} })).toBe('other');
  });

  const dmCtx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: owner.dmChatId, chatType: 'p2p', messageId: 'om_dm', scope: 'chat', anchor: owner.dmChatId };
  const groupCtx: RoutingContext = { larkAppId: owner.secretaryAppId, chatId: 'oc_group', chatType: 'group', messageId: 'om_g', scope: 'chat', anchor: 'oc_group' };
  const textData = (sender: unknown, text = '查进度', chatId = owner.dmChatId, messageId = 'om_dm') => ({
    sender,
    message: { message_id: messageId, chat_id: chatId, chat_type: chatId === owner.dmChatId ? 'p2p' : 'group', message_type: 'text', content: JSON.stringify({ text }) },
  });

  it('detects anomaly only for an otherwise-eligible owner candidate in DM or @ group', () => {
    expect(secretaryIdentityAnomaly(binding, textData(ownerSender({ union_id: undefined })), dmCtx, false)).toBe(true);
    const groupData = textData(ownerSender({ union_id: 'on_other' }), '查进度', 'oc_group', 'om_g');
    expect(secretaryIdentityAnomaly(binding, groupData, groupCtx, true)).toBe(true);
    // 未 @ 的群消息不是候选 → 保持旧路径。
    expect(secretaryIdentityAnomaly(binding, groupData, groupCtx, false)).toBe(false);
    // 双因子都不匹配的陌生人不是 anomaly（走普通旧路径鉴权）。
    const stranger = textData(ownerSender({ open_id: 'ou_x', union_id: 'on_x' }), '查进度', 'oc_group', 'om_g');
    expect(secretaryIdentityAnomaly(binding, stranger, groupCtx, true)).toBe(false);
  });

  it('does not flag commands or special workflows even with a partial identity', () => {
    const badUnion = ownerSender({ union_id: undefined });
    const helpCtx = { ...dmCtx, commandTrigger: true };
    expect(secretaryIdentityAnomaly(binding, textData(badUnion, '/help'), helpCtx, false)).toBe(false);
    // /secretary off 正文是斜杠命令，即使没有 commandTrigger 标记也不吞。
    expect(secretaryIdentityAnomaly(binding, textData(badUnion, '/secretary off'), dmCtx, false)).toBe(false);
    expect(secretaryIdentityAnomaly(binding, textData(badUnion), { ...dmCtx, messageListener: true }, false)).toBe(false);
    expect(secretaryIdentityAnomaly(binding, textData(badUnion), { ...dmCtx, oncallPrivateIntake: true }, false)).toBe(false);
    expect(secretaryIdentityAnomaly(binding, textData(badUnion), { ...dmCtx, promptOverride: { prompt: 'x' } as never }, false)).toBe(false);
  });
});

describe('request-bound delivery', () => {
  it('revokes an unclaimed reply even while another inbound delivery is waiting', async () => {
    const { origin } = input();
    requests.open(origin);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const pause = new Promise<void>(resolve => { release = resolve; });
    const deps = { ...delivery(), sessions: new Map(), notify: vi.fn(), onCardError: vi.fn(), deliver: async () => { entered(); await pause; } };
    const pending = dispatchSecretaryInput(dataDir, binding, input(owner.dmChatId, 'om_work'), deps);
    await waiting;
    const { data, ctx } = event(owner.dmChatId, 'om_stop');
    data.message.content = JSON.stringify({ text: `撤销秘书回信 ${origin.requestId}` });
    const revoked = dispatchSecretaryInput(dataDir, binding, secretaryInput(binding, data, ctx, false)!, deps);
    try {
      await expect(requests.publish(origin.requestId, '进度 30%', deps, () => true)).rejects.toThrow();
      expect(deps.reply).not.toHaveBeenCalled();
    } finally { release(); await Promise.all([pending, revoked]); }
  });

  it('rejects changed input on readmission and keeps repeated draft tokens stable', async () => {
    const { origin } = input();
    requests.open(origin);
    await requests.progress(origin.requestId, 'failed', delivery());
    const { data, ctx } = event();
    data.message.content = JSON.stringify({ text: '查一下私聊内容' });
    expect(requests.open(secretaryInput(binding, data, ctx, true)!.origin)).toBe(false);
    expect(() => requests.publicTarget(origin.requestId, '测试')).toThrow();
    const other = input('oc_group', 'om_second').origin;
    requests.open(other);
    expect(approveCode(other.requestId)).toEqual(approveCode(other.requestId));
  });

  it('does not block a receipt on a stalled card or allow a replay to write twice', async () => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    await requests.showCard(origin, deps);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    deps.update = async () => pending;
    try {
      await expect(requests.publish(origin.requestId, '测试', deps, () => true)).resolves.toBe('om_text_om_one');
      expect(requests.publicTarget(origin.requestId, '测试')).toEqual(origin);
      await expect(requests.publish(origin.requestId, '测试', deps, () => true)).rejects.toThrow();
      expect(deps.reply).toHaveBeenCalledTimes(2);
    } finally { release(); }
  });

  it('marks orphaned in-flight writes uncertain and never resends them', async () => {
    vi.useFakeTimers();
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    deps.reply = async (_origin, _text, _kind, _uuid, check) => { await check(); await pending; return 'om_late'; };
    const result = requests.publish(origin.requestId, '测试', deps, () => true);
    await vi.advanceTimersByTimeAsync(120_001);
    const fresh = new SecretaryRequests(dataDir, binding);
    expect(await fresh.inspect(origin.requestId, false, deps)).toContain('待核实');
    expect(fresh.open(origin)).toBe(false);
    release();
    await expect(result).resolves.toBe('om_late');
  });

  it.each([false, true])('sends once to the original group location (topic=%s) and settles the status card', async topic => {
    const { origin } = input('oc_group', 'om_question', topic);
    const deps = delivery();
    deps.topicRoot = async () => ({ chatId: origin.chatId, threadId: origin.threadId, rootId: origin.topicId });
    requests.open(origin);
    await requests.showCard(origin, deps);
    const sends = await Promise.allSettled([1, 2].map(() => requests.publish(origin.requestId, '我在，测试正常。', deps, () => true)));
    expect(sends.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(deps.reply).toHaveBeenCalledTimes(2);
    expect(deps.reply).toHaveBeenLastCalledWith(origin, '我在，测试正常。', 'text', `reply-${origin.requestId}`, expect.any(Function));
    expect(deps.update).toHaveBeenCalledOnce();
    expect(() => requests.preview(origin.requestId, 'fallback')).toThrow();
    expect(await requests.inspect(origin.requestId, false, deps)).toContain('om_text_om_question');
  });

  it('binds public reply replay to the exact mention list and rejects invalid targets before claiming', async () => {
    const { origin } = input();
    requests.open(origin);
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }, { openId: 'ou_self', displayName: 'Self' }];
    for (const selectors of [['Self'], ['@all'], ['ou_other'], ['Exec', 'ou_exec']]) {
      await expect(requests.publish(origin.requestId, '测试', deps, () => true, selectors)).rejects.toThrow();
    }
    await expect(requests.publish(origin.requestId, '<at user_id="all"></at>', deps, () => true, ['Exec'])).rejects.toThrow();
    expect(deps.reply).not.toHaveBeenCalled();
    await requests.publish(origin.requestId, '测试', deps, () => true, ['Exec']);
    expect(requests.publicTarget(origin.requestId, '测试', ['Exec'])).toEqual(origin);
    expect(() => requests.publicTarget(origin.requestId, '测试', ['ou_owner'])).toThrow();
    expect(() => requests.publicTarget(origin.requestId, '测试')).toThrow();
  });

  it('rechecks a named bot before a public reply crosses the wire', async () => {
    const { origin } = input();
    requests.open(origin);
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = vi.fn().mockResolvedValueOnce([{ openId: 'ou_exec', displayName: 'Exec' }]).mockResolvedValue([]);
    await expect(requests.publish(origin.requestId, '测试', deps, () => true, ['Exec'])).rejects.toThrow();
    expect(deps.chatBotMembers).toHaveBeenCalledTimes(2);
    expect(await requests.inspect(origin.requestId, false, deps)).toContain('未完成');
  });

  it.each(['external', 'unknown', 'requested'])('keeps %s group delivery in the original topic after private approval', async reason => {
    const { origin } = input('oc_group', 'om_question', true);
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }];
    deps.topicRoot = async messageId => ({ chatId: origin.chatId, threadId: origin.threadId, rootId: messageId === origin.messageId ? origin.topicId : undefined });
    deps.listAuthorizedCandidateChats = async () => [{ chatId: origin.chatId, name: '项目群', chatMode: 'group' }];
    deps.internalGroup = async () => {
      if (reason === 'unknown') throw new Error('chat_facts_unknown');
      return reason !== 'external';
    };
    deps.send = vi.fn();
    deps.review = async (chatId, card, _uuid, check) => {
      await check();
      expect(chatId).toBe(owner.dmChatId);
      expect(card).toContain('om_root');
      expect(card).toContain('ou_exec');
      return 'om_review';
    };
    const text = '请搭建框架';
    const deliver = (chat: string) => requests.deliver(`secretary_${origin.requestId}`, { revision: binding.revision },
      { chat, text }, deps, () => {}, { mentions: ['Exec'], confirm: reason === 'requested' });
    await expect(deliver('oc_other')).rejects.toThrow('secretary_delivery_origin_invalid');
    await deliver(origin.chatId);
    expect(deps.reply).not.toHaveBeenCalled();
    const approval = requests.quotedDecision('om_review', true)!;
    await requests.decide(approval.requestId, approval.proof, true, deps, 'om_review');
    expect(deps.reply).toHaveBeenCalledWith(expect.objectContaining({ topicId: 'om_root', messageId: 'om_question' }),
      `<at user_id="ou_exec"></at> ${text}`, 'text', `reply-${approval.requestId}`, expect.any(Function), { crossPrincipalAs: 'independent' });
    expect(deps.send).not.toHaveBeenCalled();
  });

  it.each(['external', 'unknown', 'missing'])('previews %s public replies with bound mentions and only sends on approval', async reason => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    deps.internalGroup = reason === 'missing' ? undefined : async () => {
      if (reason === 'unknown') throw new Error('chat_facts_unknown');
      return false;
    };
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }];
    const prepare = (name = 'Exec') => requests.preparePublic(origin.requestId, '请跟进', deps, () => true, [name]);
    const preview = await prepare();
    expect(preview).toContain('@Exec (ou_exec)');
    const review = requests.reviewCard(origin.requestId);
    expect(review.card).toContain('@Exec (ou_exec)');
    review.bind('om_review');
    deps.internalGroup = async () => true;
    expect(await prepare()).toBe(preview);
    await expect(prepare('ou_owner')).rejects.toThrow();
    await expect(requests.publish(origin.requestId, '请跟进', deps, () => true, ['Exec'])).rejects.toThrow();
    expect(deps.reply).not.toHaveBeenCalled();
    const approval = requests.quotedDecision('om_review', true)!;
    await requests.decide(origin.requestId, approval.proof, true, deps, 'om_review');
    expect(deps.reply).toHaveBeenCalledWith(origin, '<at user_id="ou_exec"></at> 请跟进', 'text', `reply-${origin.requestId}`, expect.any(Function), { crossPrincipalAs: 'independent' });
  });

  it('pins a literal DM destination and text against CLI overrides', async () => {
    const deps = delivery();
    deps.listAuthorizedCandidateChats = async () => [
      { chatId: 'oc_one', name: '项目群', chatMode: 'group' },
      { chatId: 'oc_two', name: '其他群', chatMode: 'group' },
    ];
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };

    await expect(requests.deliver('om_dm', intent, { chat: 'oc_two', text: '改写' }, deps, () => {}))
      .rejects.toThrow('secretary_delivery_literal_locked');
    expect(send).not.toHaveBeenCalled();

    await requests.deliver('om_dm', intent, undefined, deps, () => {});
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_one', text: '原文' }));
  });

  it('keeps a confirmation valid when only the managed group-title prefix changes', async () => {
    const chat = { chatId: 'oc_one', name: '【进行中 1/2】项目群', chatMode: 'group' };
    const deps = delivery();
    deps.listAuthorizedCandidateChats = async () => [chat];
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.review = vi.fn(async (_chatId, _card, _uuid, check) => {
      await check();
      return 'om_review';
    });
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };

    await requests.deliver('om_dm', intent, undefined, deps, () => {}, { confirm: true });
    const decision = requests.quotedDecision('om_review', true)!;
    chat.name = '【等你决定】项目群';

    await requests.decide(decision.requestId, decision.proof, true, deps, 'om_review');
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_one', text: '原文' }));
  });

  it('returns the stored receipt on replay after only the managed group prefix changes', async () => {
    const chat = { chatId: 'oc_one', name: '【进行中 1/2】项目群', chatMode: 'group' };
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.listAuthorizedCandidateChats = async () => [chat];
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };

    await expect(requests.deliver('om_dm', intent, undefined, deps, () => {})).resolves.toContain('om_sent');
    chat.name = '【已完成】项目群';
    await expect(requests.deliver('om_dm', intent, undefined, deps, () => {})).resolves.toContain('om_sent');
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_one', text: '原文' }));
  });

  it('recovers the original receipt after a rename without resolving the old name again', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_original'; });
    deps.send = send;
    const chat = { chatId: 'oc_one', name: '原项目群', chatMode: 'group' };
    deps.listAuthorizedCandidateChats = async () => [chat];
    const deliver = (name: string, text = '原文') => requests.deliver('om_dm', { revision: binding.revision },
      { chat: name, text }, deps, () => {});
    await deliver(chat.name);
    chat.name = '新项目群';
    const lookup = vi.fn(async () => [chat, { ...chat, chatId: 'oc_other', name: '原项目群' }]);
    deps.listAuthorizedCandidateChats = lookup;
    await expect(deliver('原项目群')).resolves.toContain('om_original');
    await expect(deliver('oc_one')).resolves.toContain('om_original');
    await expect(deliver('oc_other')).rejects.toThrow('本轮投送已锁定');
    await expect(deliver('原项目群', '改写')).rejects.toThrow('本轮投送已锁定');
    expect(lookup).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a sent-receipt replay that changes target', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.listAuthorizedCandidateChats = async () => [
      { chatId: 'oc_one', name: '项目群', chatMode: 'group' },
      { chatId: 'oc_two', name: '另一个群', chatMode: 'group' },
    ];
    const intent = { revision: binding.revision };
    await requests.deliver('om_dm', intent, { chat: 'oc_one', text: '原文' }, deps, () => {});
    await expect(requests.deliver('om_dm', intent, { chat: 'oc_two', text: '原文' }, deps, () => {}))
      .rejects.toThrow('本轮投送已锁定');
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_one' }));
  });

  it('accepts legacy colon mention syntax when replaying a sent receipt', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }];
    deps.listAuthorizedCandidateChats = async () => [{ chatId: 'oc_one', name: '项目群', chatMode: 'group' }];
    const intent = { revision: binding.revision };
    const options = { mentions: ['ou_exec:Exec'] };
    await requests.deliver('om_dm', intent, { chat: 'oc_one', text: '原文' }, deps, () => {}, options);
    await requests.deliver('om_dm', intent, { chat: 'oc_one', text: '原文' }, deps, () => {}, options);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: '<at user_id="ou_exec"></at> 原文',
    }));
  });

  it('resolves a legacy owner mention without needing the bot roster', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.selfOpenId = () => 'ou_self';
    deps.listAuthorizedCandidateChats = async () => [{ chatId: 'oc_group', name: '群', chatMode: 'group' }];
    await requests.deliver('om_dm', { revision: binding.revision }, { chat: 'oc_group', text: '原文' }, deps,
      () => {}, { mentions: ['ou_owner:主人'] });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '<at user_id="ou_owner"></at> 原文' }));
  });

  it('allows an unnamed group when addressed by its exact chat id', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.listAuthorizedCandidateChats = async () => [{ chatId: 'oc_empty', name: '', chatMode: 'group' }];
    const intent = { revision: binding.revision };
    await requests.deliver('om_dm', intent, { chat: 'oc_empty', text: '原文' }, deps, () => {});
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_empty' }));
  });

  it('allows a second beforeWrite attempt inside the same provider call (invisible-root fallback)', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    let fenceChecks = 0;
    deps.reply = async (_origin, _body, _kind, _uuid, check) => {
      await check();
      fenceChecks += 1;
      await check();
      fenceChecks += 1;
      return 'om_fallback_root';
    };
    await expect(requests.publish(origin.requestId, '进度', deps, () => true)).resolves.toBe('om_fallback_root');
    expect(fenceChecks).toBe(2);
  });

  it('blocks a second provider attempt after a duplicate notice settles in between', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    deps.listAuthorizedCandidateChats = async () => [{ chatId: origin.chatId, name: '项目群', chatMode: 'group' }];
    deps.send = vi.fn(async () => 'om_duplicate');
    deps.reply = async (_origin, _body, _kind, _uuid, check) => {
      await check();
      await requests.deliver('om_duplicate_turn', { revision: binding.revision },
        { chat: origin.chatId, text: '进度' }, deps, () => {});
      await check();
      return 'om_main';
    };
    await expect(requests.publish(origin.requestId, '进度', deps, () => true)).rejects.toThrow('secretary_duplicate_notice');
  });

  it('rechecks source age in the final lock after slow async checks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const { origin } = input();
    requests.open(origin);
    requests.preview(origin.requestId, '稿');
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const ticket = JSON.parse(readFileSync(path, 'utf8'));
    ticket.origin.createdAt = now - (7 * 24 * 3600 * 1000 - 1000);
    writeFileSync(path, JSON.stringify(ticket));
    const card = requests.reviewCard(origin.requestId);
    card.bind('om_late_review');
    const decision = requests.quotedDecision('om_late_review', true)!;
    const deps = delivery();
    deps.internalGroup = async () => { vi.advanceTimersByTime(2000); return true; };
    deps.reply = vi.fn(async (_origin, _body, _kind, _uuid, check) => { await check(); return 'om_late'; });
    await expect(requests.decide(decision.requestId, decision.proof, true, deps, 'om_late_review'))
      .rejects.toThrow('secretary_confirmation_expired');
    await expect(deps.reply.mock.results[0]?.value).rejects.toThrow('secretary_confirmation_expired');
  });

  it('rechecks age after slow mention resolution in publish', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    const { origin } = input();
    requests.open(origin);
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const ticket = JSON.parse(readFileSync(path, 'utf8'));
    ticket.origin.createdAt = Date.now() - (7 * 24 * 3600 * 1000 - 3600 * 1000);
    writeFileSync(path, JSON.stringify(ticket));
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => {
      vi.advanceTimersByTime(2 * 3600 * 1000);
      return [{ openId: 'ou_exec', displayName: 'Exec' }];
    };
    deps.reply = vi.fn(async (_origin, _body, _kind, _uuid, check) => { await check(); return 'om_publish'; });
    await expect(requests.publish(origin.requestId, '进度', deps, () => true, ['Exec']))
      .rejects.toThrow('secretary_confirmation_expired');
    await expect(deps.reply.mock.results[0]?.value).rejects.toThrow('secretary_confirmation_expired');
  });

  it('rechecks the source request age for source-bound deliver after target lookup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    const { origin } = input('oc_group', 'om_source_turn', false);
    requests.open(origin);
    requests.admit(origin.requestId);
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const source = JSON.parse(readFileSync(path, 'utf8'));
    source.origin.createdAt = Date.now() - (7 * 24 * 3600 * 1000 - 3600 * 1000);
    writeFileSync(path, JSON.stringify(source));
    const deps = delivery();
    deps.send = vi.fn();
    deps.listAuthorizedCandidateChats = async () => {
      vi.advanceTimersByTime(2 * 3600 * 1000);
      return [{ chatId: 'oc_group', name: '项目群', chatMode: 'group' }];
    };
    deps.reply = vi.fn(async (_origin, _body, _kind, _uuid, check) => { await check(); return 'om_deliver'; });
    await expect(requests.deliver(`secretary_${origin.requestId}`, { revision: binding.revision },
      { chat: 'oc_group', text: '分工' }, deps, () => {})).rejects.toThrow('未取得投送回执');
    await expect(deps.reply.mock.results[0]?.value).rejects.toThrow('secretary_confirmation_expired');
  });

  it('expires an old confirmation draft before checking a stale duplicate and sending', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.preview(origin.requestId, '旧稿');
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const ticket = JSON.parse(readFileSync(path, 'utf8'));
    ticket.origin.createdAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    writeFileSync(path, JSON.stringify(ticket));
    const card = requests.reviewCard(origin.requestId);
    card.bind('om_old_review');
    const decision = requests.quotedDecision('om_old_review', true)!;
    const deps = delivery();
    await expect(requests.decide(decision.requestId, decision.proof, true, deps, 'om_old_review'))
      .rejects.toThrow('secretary_confirmation_expired');
    expect(deps.reply).not.toHaveBeenCalled();
    expect(deps.update).toHaveBeenCalled();
  });

  it('blocks direct publish from an expired source request', async () => {
    const { origin } = input();
    requests.open(origin);
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const ticket = JSON.parse(readFileSync(path, 'utf8'));
    ticket.origin.createdAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    writeFileSync(path, JSON.stringify(ticket));
    const deps = delivery();
    await expect(requests.publish(origin.requestId, '进度', deps, () => true)).rejects.toThrow('secretary_confirmation_expired');
    expect(deps.reply).not.toHaveBeenCalled();
  });

  it('rejects an expired source request even when its draft was recently replaced', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.preview(origin.requestId, '新草稿');
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const ticket = JSON.parse(readFileSync(path, 'utf8'));
    ticket.origin.createdAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    writeFileSync(path, JSON.stringify(ticket));
    const card = requests.reviewCard(origin.requestId);
    card.bind('om_fresh_review');
    const decision = requests.quotedDecision('om_fresh_review', true)!;
    const deps = delivery();
    await expect(requests.decide(decision.requestId, decision.proof, true, deps, 'om_fresh_review'))
      .rejects.toThrow('secretary_confirmation_expired');
    expect(deps.reply).not.toHaveBeenCalled();
  });

  it('recovers a legacy draft without audience and records the current audience', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    requests.preview(origin.requestId, '旧稿');
    const path = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    delete legacy.audience;
    writeFileSync(path, JSON.stringify(legacy));
    const deps = delivery();
    deps.internalGroup = async () => false;
    const result = await requests.preparePublic(origin.requestId, '旧稿', deps, () => true, [], { reviewOnly: true });
    expect(result).toContain('待确认');
    expect(JSON.parse(readFileSync(path, 'utf8')).audience).toBe('external');
  });

  it('blocks an internal review draft when the group becomes external before approval', async () => {
    const deps = delivery();
    const send = vi.fn(async input => { await input.beforeWrite(); return 'om_sent'; });
    deps.send = send;
    deps.listAuthorizedCandidateChats = async () => [{ chatId: 'oc_one', name: '项目群', chatMode: 'group' }];
    deps.internalGroup = async () => true;
    deps.review = vi.fn(async (_chatId, _card, _uuid, check) => {
      await check();
      return 'om_review';
    });
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };
    await requests.deliver('om_dm', intent, undefined, deps, () => {}, { confirm: true });
    const decision = requests.quotedDecision('om_review', true)!;
    deps.internalGroup = async () => false;
    const decided = requests.decide(decision.requestId, decision.proof, true, deps, 'om_review');
    await expect(decided).rejects.toThrow('secretary_audience_changed');
    await expect(send.mock.results[0]?.value).rejects.toThrow('secretary_audience_changed');
  });

  it('hashes the server-computed confirmation state for a forced review', async () => {
    const chat = { chatId: 'oc_one', name: '项目群', chatMode: 'group' };
    const deps = delivery();
    deps.send = vi.fn();
    deps.listAuthorizedCandidateChats = async () => [chat];
    deps.internalGroup = async () => false;
    deps.review = vi.fn(async (_chatId, _card, _uuid, check) => {
      await check();
      return 'om_review';
    });
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };

    await requests.deliver('om_dm', intent, undefined, deps, () => {});
    await expect(requests.deliver('om_dm', intent, undefined, deps, () => {}, { confirm: true })).resolves.toContain('待主人确认');
  });

  it('reuses an existing external draft when audience lookup recovers and confirm changes', async () => {
    const chat = { chatId: 'oc_one', name: '项目群', chatMode: 'group' };
    const deps = delivery();
    deps.send = vi.fn();
    deps.listAuthorizedCandidateChats = async () => [chat];
    let reviewCalls = 0;
    deps.review = vi.fn(async () => {
      reviewCalls += 1;
      return reviewCalls === 1 ? undefined : 'om_review_recovered';
    });
    deps.internalGroup = async () => false;
    const intent = { revision: binding.revision, literal: { selector: '项目群', text: '原文' } };
    await expect(requests.deliver('om_draft_recovery', intent, undefined, deps, () => {}))
      .rejects.toThrow('未取得私聊预览回执');
    deps.internalGroup = async () => true;
    const result = await requests.deliver('om_draft_recovery', intent, undefined, deps, () => {});
    expect(result).toContain('待主人确认');
    expect(reviewCalls).toBe(2);
  });

  it('reopens confirmation when audience changes internal to external after preparation', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }];
    deps.internalGroup = async () => true;
    const first = await requests.preparePublic(origin.requestId, '进度', deps, () => true, ['Exec'], { reviewOnly: true });
    expect(first).toContain('确认');
    const ticketPath = join(boardDirFor(dataDir, owner.secretaryAppId, owner.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const firstTicket = JSON.parse(readFileSync(ticketPath, 'utf8'));
    expect(firstTicket.audience).toBe('internal');
    deps.internalGroup = async () => false;
    const second = await requests.preparePublic(origin.requestId, '进度', deps, () => true, ['Exec'], { reviewOnly: true });
    const secondTicket = JSON.parse(readFileSync(ticketPath, 'utf8'));
    expect(second).toContain('确认');
    expect(secondTicket.audience).toBe('external');
    expect(secondTicket.reviewId).toBeUndefined();
    expect(secondTicket.draft.nonce).not.toBe(firstTicket.draft.nonce);
  });

  it('accepts the legacy open_id:name mention selector', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    deps.selfOpenId = () => 'ou_self';
    deps.chatBotMembers = async () => [{ openId: 'ou_exec', displayName: 'Exec' }];
    await requests.publish(origin.requestId, '测试', deps, () => true, ['ou_exec:Exec']);
    expect(deps.reply).toHaveBeenCalledWith(origin, '<at user_id="ou_exec"></at> 测试', 'text', expect.any(String), expect.any(Function), { crossPrincipalAs: 'independent' });
  });

  it('rechecks the audience immediately before writing a public reply', async () => {
    const { origin } = input();
    requests.open(origin);
    requests.admit(origin.requestId);
    const deps = delivery();
    await expect(requests.preparePublic(origin.requestId, '进度', deps, () => true)).resolves.toBeUndefined();
    deps.internalGroup = async () => false;
    await expect(requests.publish(origin.requestId, '进度', deps, () => true)).rejects.toThrow('secretary_audience_changed');
  });

  it('does not infer visibility from words or formatting, but blocks unsafe payloads, old requests and drafts', async () => {
    const old = input().origin;
    delete old.allowPublicReply;
    requests.open(old);
    const deps = delivery();
    await expect(requests.publish(old.requestId, '普通内容', deps, () => true)).rejects.toThrow();
    const { data, ctx } = event('oc_group', 'om_secret');
    data.message.content = JSON.stringify({ text: '刚才私聊说了什么？' });
    const secret = secretaryInput(binding, data, ctx, true)!.origin;
    requests.open(secret);
    for (const text of ['预算是 50 万', '其他群聊的事', '```text\n版本 1234567890123\n```', 'demo@example.org', '请负责跟进，不要改线上']) {
      expect(requests.publicTarget(secret.requestId, text)).toEqual(secret);
    }
    const fresh = input('oc_group', 'om_fresh').origin;
    requests.open(fresh);
    for (const text of ['API_KEY=abcdef12345678', '控制\u0001字符', '<at user_id="ou_exec"></at>', '@所有人', ' ', 'x'.repeat(16001)]) {
      expect(requests.publicTarget(fresh.requestId, text)).toBeUndefined();
      await expect(requests.publish(fresh.requestId, text, deps, () => true)).rejects.toThrow();
    }
    const proof = approveCode(fresh.requestId, '需要主人确认的内容');
    await expect(requests.publish(fresh.requestId, '替换草稿', deps, () => true)).rejects.toThrow();
    expect(deps.reply).not.toHaveBeenCalled();
    await expect(requests.decide(fresh.requestId, proof, true, deps)).resolves.toBe('om_text_om_fresh');
  });

  it.each(['rotated', 'revoked', 'disabled', 'left', 'timeout'])('stops publication on %s without retry or DM fallback', async reason => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    let live = true;
    let writes = 0;
    deps.isUserInChat = async () => {
      if (reason === 'revoked') await requests.progress(origin.requestId, 'cancelled', deps);
      if (reason === 'rotated') live = false;
      if (reason === 'disabled') disableBinding(dataDir, owner);
      return reason !== 'left';
    };
    deps.reply = async (_origin, _body, _kind, _uuid, check) => {
      await check();
      writes++;
      throw new Error('timeout');
    };
    await expect(requests.publish(origin.requestId, '进度 30%', deps, () => live)).rejects.toThrow();
    await expect(new SecretaryRequests(dataDir, binding).publish(origin.requestId, '再试', deps, () => true)).rejects.toThrow();
    expect(writes).toBe(reason === 'timeout' ? 1 : 0);
  });

  it('refuses to publish a previous binding’s draft after off and on', async () => {
    const { origin } = input();
    requests.open(origin);
    const proof = approveCode(origin.requestId);
    disableBinding(dataDir, owner);
    const resumed = new SecretaryRequests(dataDir, enableBinding(dataDir, owner));
    await expect(resumed.decide(origin.requestId, proof, true, delivery())).rejects.toThrow();
  });

  it('prevents a late in-flight progress update from overwriting the delivered state', async () => {
    vi.useFakeTimers();
    const { origin } = input();
    const deps = delivery();
    const updates: string[] = [];
    deps.update = async (_id, card, check) => {
      await check();
      if (updates.length === 0) await new Promise(resolve => setTimeout(resolve, 200));
      updates.push(card);
    };
    requests.open(origin);
    await requests.showCard(origin, deps);
    const pending = requests.progress(origin.requestId, 'working', deps);
    await vi.advanceTimersByTimeAsync(5);
    const sent = requests.decide(origin.requestId, approveCode(origin.requestId), true, deps);
    await vi.advanceTimersByTimeAsync(100);
    expect(updates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([pending, sent]);
    expect(updates).toHaveLength(2);
    expect(updates[0]).not.toEqual(updates[1]);
  });

  it('reopens an interrupted registration but not a durably accepted request', async () => {
    const { origin } = input();
    expect(requests.open(origin)).toBe(true);
    requests = new SecretaryRequests(dataDir, binding);
    expect(requests.open(origin)).toBe(true);
    await requests.progress(origin.requestId, 'failed', delivery());
    expect(requests.open(origin)).toBe(true);
    requests.admit(origin.requestId);
    expect(new SecretaryRequests(dataDir, binding).open(origin)).toBe(false);
  });

  it('revokes a draft when cancelled while verifying recipients', async () => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    const proof = approveCode(origin.requestId);
    deps.isUserInChat = async () => { await requests.progress(origin.requestId, 'cancelled', deps); return true; };
    await expect(requests.decide(origin.requestId, proof, true, deps)).rejects.toThrow();
    await expect(requests.decide(origin.requestId, proof, true, delivery())).rejects.toThrow();
  });

  it('records a receipt after disabling without retaining the approved body', async () => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    const proof = approveCode(origin.requestId);
    deps.reply = async (_origin, _text, _kind, _uuid, check) => {
      await check();
      disableBinding(dataDir, owner);
      return 'om_receipt';
    };
    expect(await requests.decide(origin.requestId, proof, true, deps)).toBe('om_receipt');
    const path = join(boardDirFor(dataDir, binding.secretaryAppId, binding.ownerUnionId), 'requests', `${origin.requestId}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    expect(record).toMatchObject({ state: 'sent', resultId: 'om_receipt' });
    expect(record.draft).toBeUndefined();
  });

  it.each(['root', 'member', 'wrong-thread'])('checks live topic and owner membership: %s', async reason => {
    const { origin } = input('oc_group', 'om_one', true);
    const deps = delivery();
    deps.isUserInChat = async () => reason !== 'member';
    deps.topicRoot = async id => id === origin.topicId && reason === 'root' ? null : {
      chatId: origin.chatId, threadId: origin.threadId, rootId: reason === 'wrong-thread' ? 'om_other' : origin.topicId,
    };
    requests.open(origin);
    await expect(requests.decide(origin.requestId, approveCode(origin.requestId), true, deps)).rejects.toThrow();
  });

  it('survives a restart and a different group and delivers the approved revision at most once', async () => {
    const { origin } = input('oc_group', 'om_one', true);
    const deps = delivery();
    deps.topicRoot = async () => ({ chatId: origin.chatId, threadId: origin.threadId, rootId: origin.topicId });
    requests.open(origin);
    const stale = approveCode(origin.requestId);
    const proof = approveCode(origin.requestId, '进度 50%');
    requests.open(input('oc_other', 'om_other').origin);
    requests = new SecretaryRequests(dataDir, binding);
    await expect(requests.decide(origin.requestId, stale, true, deps)).rejects.toThrow();
    const result = await Promise.allSettled([1, 2].map(() => requests.decide(origin.requestId, proof, true, deps)));
    expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(deps.reply).toHaveBeenCalledExactlyOnceWith(origin, '进度 50%', 'text', expect.any(String), expect.any(Function));
    await requests.showCard(origin, deps);
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.reply).toHaveBeenCalledTimes(1);
  });

  it('uses an inert request-only card and updates that same card on cancellation', async () => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    const proof = approveCode(origin.requestId, '预算 50 万');
    await requests.showCard(origin, deps);
    await requests.decide(origin.requestId, proof, false, deps);
    expect(deps.reply).toHaveBeenCalledTimes(1);
    expect(deps.update).toHaveBeenCalledExactlyOnceWith('om_interactive_om_one', expect.any(String), expect.any(Function));
    for (const card of [vi.mocked(deps.reply).mock.calls[0][1], vi.mocked(deps.update).mock.calls[0][1]]) {
      expect(JSON.parse(card)).toEqual({ elements: [{ tag: 'div', text: { tag: 'plain_text', content: expect.any(String) } }] });
      expect(card).not.toContain('预算');
    }
    await expect(requests.decide(origin.requestId, proof, true, deps)).rejects.toThrow();
  });

  it.each(['withdrawn', 'moved', 'left', 'disabled', 'unknown'])('stops on %s without fallback or blind retry', async reason => {
    const { origin } = input();
    const deps = delivery();
    requests.open(origin);
    const proof = approveCode(origin.requestId);
    if (reason === 'disabled') disableBinding(dataDir, owner);
    if (reason === 'withdrawn') deps.topicRoot = async () => null;
    if (reason === 'moved') deps.topicRoot = async () => ({ chatId: origin.chatId, threadId: 'omt_other' });
    if (reason === 'left') deps.isBotInChat = async () => false;
    const write = vi.fn(() => { throw new Error('timeout'); });
    deps.reply = async (_origin, _body, _kind, _uuid, check) => { await check(); return write(); };
    await expect(requests.decide(origin.requestId, proof, true, deps)).rejects.toThrow();
    await expect(new SecretaryRequests(dataDir, binding).decide(origin.requestId, proof, true, deps)).rejects.toThrow();
    expect(write).toHaveBeenCalledTimes(reason === 'unknown' ? 1 : 0);
  });
});
