import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  handleWecomTopicEvent,
  renderWecomTopicContent,
  resetWecomTopicSeen,
  WECOM_TOPIC_MAX_SEEN_ENTRIES,
  type WecomTopicDeps,
} from '../src/im/wecom/gateway/topic.js';
import { wecomRouteForMessage, DEFAULT_WECOM_SESSION_MODE } from '../src/im/wecom/config/session-mode.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';

const TOPIC = 'topic-1';
const POST = 'post-1';
const BOT = 'bot-1';

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgid: 'msg-1',
    create_time: 1_700_000_000,
    aibotid: BOT,
    topic_id: TOPIC,
    from: { userid: 'user-1' },
    msgtype: 'event',
    event: {
      eventtype: 'topic_event',
      topic_event: { type: 1, post_id: POST },
    },
    ...overrides,
  };
}

function deps(overrides: Partial<WecomTopicDeps> = {}) {
  const received: WecomInboundMessage[] = [];
  const request = vi.fn(async (path: string, body: Record<string, unknown>) => {
    if (path === 'get_post_list') {
      const ids = (body.post_id_list as string[]) ?? [];
      return {
        errcode: 0,
        post_list: ids.map(post_id => ({
          post_id,
          content: '帖子正文',
          creator: { type: 0, userid: 'user-1' },
        })),
      };
    }
    if (path === 'get_reply_list') {
      const replyId = ((body.reply_id_list as string[]) ?? [])[0];
      return {
        errcode: 0,
        reply_list: replyId
          ? [{ reply_id: replyId, content: '回复正文', creator: { type: 0, userid: 'user-1' } }]
          : [],
      };
    }
    return { errcode: 0 };
  });
  const emojis: Array<{ context: { topicId: string; postId: string; replyId?: string }; type: number; action: number }> = [];
  const postEmoji = vi.fn(async (
    context: { topicId: string; postId: string; replyId?: string },
    type: number,
    action: 0 | 1,
  ) => { emojis.push({ context, type, action }); });
  const base: WecomTopicDeps = {
    botId: BOT,
    request: request as unknown as WecomTopicDeps['request'],
    receive: async (message) => { received.push(message); },
    postEmoji,
    ...overrides,
  };
  return { deps: base, received, request, emojis };
}

beforeEach(() => {
  resetWecomTopicSeen();
});

describe('频道事件 → 入站消息', () => {
  it('新帖生成一个 topic 会话消息，正文来自拉取结果', async () => {
    const { deps: d, received, request } = deps();
    await handleWecomTopicEvent(event(), d);

    expect(request).toHaveBeenCalledWith('get_post_list', {
      topic_id: TOPIC,
      post_id_list: [POST],
      type: 0,
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      messageId: 'topic-coord:topic-1:post-1:post',
      userId: 'user-1',
      conversationId: TOPIC,
      chatType: 'topic',
      text: '帖子正文',
      topicPostId: POST,
      replyContext: { requestId: '', topic: { topicId: TOPIC, postId: POST } },
    });
  });

  it('帖子下的回复续接同一个帖子会话', async () => {
    const { deps: d, received, request } = deps();
    await handleWecomTopicEvent(event({
      event: {
        eventtype: 'topic_reply_event',
        topic_reply_event: { type: 1, post_id: POST, reply_id: 'reply-1' },
      },
    }), d);

    expect(request).toHaveBeenCalledWith('get_reply_list', {
      topic_id: TOPIC,
      post_id: POST,
      reply_id_list: ['reply-1'],
      type: 0,
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      chatType: 'topic',
      conversationId: TOPIC,
      topicPostId: POST,
      topicReplyId: 'reply-1',
      text: '回复正文',
    });
    const route = wecomRouteForMessage(received[0], { sessionMode: DEFAULT_WECOM_SESSION_MODE });
    expect(JSON.parse(route)).toEqual(['topic', TOPIC, POST]);
  });

  it('不同帖子得到不同会话键', async () => {
    const { deps: d, received } = deps();
    await handleWecomTopicEvent(event({ msgid: 'msg-a' }), d);
    await handleWecomTopicEvent(event({
      msgid: 'msg-b',
      event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: 'post-2' } },
    }), d);

    expect(received).toHaveLength(2);
    const routes = received.map(message => wecomRouteForMessage(message, { sessionMode: DEFAULT_WECOM_SESSION_MODE }));
    expect(new Set(routes).size).toBe(2);
  });

  it('@ 事件与本事件指向同一帖子时被去重', async () => {
    const { deps: d, received } = deps();
    await handleWecomTopicEvent(event(), d);
    await handleWecomTopicEvent(event({
      msgid: 'msg-2',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: POST } },
    }), d);

    expect(received).toHaveLength(1);
  });

  it('机器人自己发的帖子不再触发任务', async () => {
    const { deps: d, received } = deps({
      request: (async () => ({
        errcode: 0,
        post_list: [{ post_id: POST, content: '自己发的', creator: { type: 1, aibotid: BOT } }],
      })) as unknown as WecomTopicDeps['request'],
    });
    await handleWecomTopicEvent(event(), d);
    expect(received).toHaveLength(0);
  });

  it('拉取失败时丢弃事件且不抛出', async () => {
    const { deps: d, received } = deps({
      request: (async () => ({ errcode: 682015, errmsg: 'invalid post_id' })) as unknown as WecomTopicDeps['request'],
    });
    await expect(handleWecomTopicEvent(event(), d)).resolves.toBeUndefined();
    expect(received).toHaveLength(0);
  });

  it('首次拉取失败释放去重键，随后同三元组的 topic_at_bot 仍会拉取并处理', async () => {
    // 回归对抗复核 F3：失败曾保留 seen 占位 60s，伴随推送被静默去重。
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { errcode: 682015, errmsg: 'busy' };
      return {
        errcode: 0,
        post_list: [{ post_id: POST, content: '帖子正文', creator: { type: 0, userid: 'user-1' } }],
      };
    }) as unknown as WecomTopicDeps['request'];
    const { deps: d, received } = deps({ request });

    await handleWecomTopicEvent(event(), d);
    await handleWecomTopicEvent(event({
      msgid: 'msg-2',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: POST } },
    }), d);

    expect(request).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(1);
  });

  it('更新 / 删除事件不触发任务', async () => {
    const { deps: d, received } = deps();
    await handleWecomTopicEvent(event({
      event: { eventtype: 'topic_event', topic_event: { type: 3, post_id: POST } },
    }), d);
    expect(received).toHaveLength(0);
  });

  it('机器人进退频道不触发任务', async () => {
    const { deps: d, received } = deps();
    await handleWecomTopicEvent(event({
      event: { eventtype: 'topic_bot_join_leave', topic_bot_join_leave: { change_type: 1 } },
    }), d);
    expect(received).toHaveLength(0);
  });
});

describe('频道里的聊天记录', () => {
  it('展开 inline_chat_record 占位符为逐条消息', async () => {
    const { deps: d, received } = deps({
      request: (async (path: string) => {
        if (path === 'get_post_list') {
          return {
            errcode: 0,
            post_list: [{
              post_id: POST,
              content: '${inline_chat_record:chat_record_ph_001}',
              creator: { type: 0, userid: 'user-1' },
              inline_chat_record_list: [{ placeholder: 'chat_record_ph_001', chat_record_id: 'cr-1' }],
            }],
          };
        }
        if (path === 'get_chat_record') {
          return {
            errcode: 0,
            body: {
              status: 0,
              msgtype: 'merged_msg',
              merged_msg: {
                msg_item: [
                  { from: { type: 0, id: 'u1' }, msgtype: 'text', text: { content: '接口 500 了' } },
                  { from: { type: 0, id: 'u2' }, msgtype: 'text', text: { content: '我看下日志' } },
                ],
              },
            },
          };
        }
        return { errcode: 0 };
      }) as unknown as WecomTopicDeps['request'],
    });

    await handleWecomTopicEvent(event(), d);

    expect(received).toHaveLength(1);
    expect(received[0].text).toContain('u1: 接口 500 了');
    expect(received[0].text).toContain('u2: 我看下日志');
    expect(received[0].text).not.toContain('inline_chat_record');
    // 正文只包标签，说明文字由 <botmux_task> 按文案键注入。
    expect(received[0].text.startsWith('<forwarded_chat_record>')).toBe(true);
    expect(received[0].text).not.toContain('作为上下文理解');
    expect(received[0].forwardedChatRecord).toBe(true);
  });

  it('展开的聊天记录里的 $& 等替换序列按原文保留', async () => {
    // 回归：替换串曾是字符串，`$&` 被 String.replace 解释成整个匹配，正文被污染。
    const { deps: d, received } = deps({
      request: (async (path: string) => {
        if (path === 'get_post_list') {
          return {
            errcode: 0,
            post_list: [{
              post_id: POST,
              content: '${inline_chat_record:cr-dollar}',
              creator: { type: 0, userid: 'user-1' },
              inline_chat_record_list: [{ placeholder: 'cr-dollar', chat_record_id: 'cr-2' }],
            }],
          };
        }
        if (path === 'get_chat_record') {
          return {
            errcode: 0,
            merged_msg: { msg_item: [
              { from: { name: 'Carol' }, msgtype: 'text', text: { content: '报价 $& 与 $100' } },
            ] },
          };
        }
        return { errcode: 0 };
      }) as unknown as WecomTopicDeps['request'],
    });

    await handleWecomTopicEvent(event(), d);

    expect(received[0].text).toContain('Carol: 报价 $& 与 $100');
    expect(received[0].text).not.toContain('inline_chat_record:cr-dollar');
  });

  it('拉取聊天记录失败时保留原正文并继续投递', async () => {
    const { deps: d, received } = deps({
      request: (async (path: string) => {
        if (path === 'get_post_list') {
          return {
            errcode: 0,
            post_list: [{
              post_id: POST,
              content: '原始正文',
              creator: { type: 0, userid: 'user-1' },
              inline_chat_record_list: [{ placeholder: 'ph', chat_record_id: 'cr-1' }],
            }],
          };
        }
        if (path === 'get_chat_record') return { errcode: 500, errmsg: 'boom' };
        return { errcode: 0 };
      }) as unknown as WecomTopicDeps['request'],
    });

    await handleWecomTopicEvent(event(), d);
    expect(received).toHaveLength(1);
    expect(received[0].text).toContain('原始正文');
  });
});

describe('频道表情反馈', () => {
  it('帖子本身贴「好的」，不贴「收到」', async () => {
    const { deps: d, received, emojis } = deps();
    await handleWecomTopicEvent(event(), d);

    expect(received).toHaveLength(1);
    expect(emojis).toHaveLength(1);
    expect(emojis[0]).toMatchObject({
      type: 42,
      action: 1,
      context: { topicId: TOPIC, postId: POST },
    });
    expect(emojis[0].context.replyId).toBeUndefined();
  });

  it('帖下的回复贴「收到」', async () => {
    const { deps: d, emojis } = deps();
    await handleWecomTopicEvent(event({
      event: {
        eventtype: 'topic_reply_event',
        topic_reply_event: { type: 1, post_id: POST, reply_id: 'reply-1' },
      },
    }), d);

    expect(emojis[0]).toMatchObject({
      type: 69,
      action: 1,
      context: { topicId: TOPIC, postId: POST, replyId: 'reply-1' },
    });
  });

  it('贴表情失败不影响任务投递', async () => {
    const { deps: d, received } = deps({
      postEmoji: async () => { throw new Error('emoji boom'); },
    });
    await handleWecomTopicEvent(event(), d);
    expect(received).toHaveLength(1);
  });
});

describe('频道正文里的 @ 占位符', () => {
  it('把机器人占位符渲染成可读文本', () => {
    const text = renderWecomTopicContent({
      content: '${inline_mention:mention_ph_001}\u200b看得到历史记录吗',
      inline_mention_list: [{
        placeholder: 'mention_ph_001',
        member: { type: 1, aibotid: 'bot-1' },
      }],
    });
    expect(text).toBe('@机器人\u200b看得到历史记录吗');
  });

  it('把成员占位符渲染成 @userid', () => {
    const text = renderWecomTopicContent({
      content: '${inline_mention:ph_2} 帮忙看下',
      inline_mention_list: [{ placeholder: 'ph_2', member: { type: 0, userid: 'U123' } }],
    });
    expect(text).toBe('@U123 帮忙看下');
  });
});

describe('频道事件并发与保序', () => {
  beforeEach(() => resetWecomTopicSeen());

  const replyEvent = (msgid: string, replyId: string) => event({
    msgid,
    event: { eventtype: 'topic_reply_event', topic_reply_event: { type: 1, post_id: POST, reply_id: replyId } },
  });

  it('同帖的原帖与回复按到达顺序受理，不被并发拉取颠倒', async () => {
    const order: string[] = [];
    let releasePost: (() => void) | undefined;
    const postGate = new Promise<void>(resolve => { releasePost = resolve; });
    const request = vi.fn(async (path: string, body: any) => {
      if (path === 'get_post_list') {
        await postGate; // 原帖正文故意晚返回
        return { errcode: 0, post_list: [{ post_id: POST, content: '原帖', creator: { type: 0, userid: 'user-1' } }] };
      }
      return { errcode: 0, reply_list: [{ reply_id: body.reply_id_list[0], content: '回复', creator: { type: 0, userid: 'user-1' } }] };
    });
    const d: WecomTopicDeps = {
      botId: BOT,
      request: request as unknown as WecomTopicDeps['request'],
      receive: async (m) => { order.push(m.topicReplyId ? 'reply' : 'post'); },
    };
    const pPost = handleWecomTopicEvent(event(), d);
    const pReply = handleWecomTopicEvent(replyEvent('msg-r', 'reply-1'), d);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('get_post_list', expect.anything()));
    releasePost!();
    await Promise.all([pPost, pReply]);
    expect(order).toEqual(['post', 'reply']);
  });

  it('首个 companion 在途失败时，并发的伴随 @ 事件排队后仍会重试受理', async () => {
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { errcode: 682015, errmsg: 'busy' };
      return { errcode: 0, post_list: [{ post_id: POST, content: '正文', creator: { type: 0, userid: 'user-1' } }] };
    });
    const received: string[] = [];
    const d: WecomTopicDeps = {
      botId: BOT,
      request: request as unknown as WecomTopicDeps['request'],
      receive: async () => { received.push('ok'); },
    };
    // 两个同三元组事件几乎同时到达（topic_event 与 topic_at_bot）。
    const p1 = handleWecomTopicEvent(event({ msgid: 'msg-1' }), d);
    const p2 = handleWecomTopicEvent(event({
      msgid: 'msg-2',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: POST } },
    }), d);
    await Promise.all([p1, p2]);
    expect(received).toEqual(['ok']);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('同进程双 Bot 接收同一帖子与回复时各自独立去重并送达', async () => {
    const botA = deps({ botId: 'bot-a' });
    const botB = deps({ botId: 'bot-b' });

    const postEvt = event({ msgid: 'msg-post-1' });
    const postAtEvt = event({
      msgid: 'msg-post-at-1',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: POST } },
    });
    const repEvt = replyEvent('msg-reply-1', 'reply-1');

    await handleWecomTopicEvent(postEvt, botA.deps);
    await handleWecomTopicEvent(postAtEvt, botA.deps);
    await handleWecomTopicEvent(postEvt, botB.deps);
    await handleWecomTopicEvent(postAtEvt, botB.deps);

    await handleWecomTopicEvent(repEvt, botA.deps);
    await handleWecomTopicEvent(repEvt, botB.deps);

    expect(botA.received.map(m => m.topicReplyId ?? 'post')).toEqual(['post', 'reply-1']);
    expect(botB.received.map(m => m.topicReplyId ?? 'post')).toEqual(['post', 'reply-1']);
  });

  it('Bot A 自回环忽略自己发的帖子后，同进程 Bot B 仍能正常接收该帖子', async () => {
    const sharedRequest = vi.fn(async () => ({
      errcode: 0,
      post_list: [{
        post_id: POST,
        content: 'Bot A 发的同步通知',
        creator: { type: 1, aibotid: 'bot-a' },
      }],
    })) as unknown as WecomTopicDeps['request'];

    const botA = deps({ botId: 'bot-a', request: sharedRequest });
    const botB = deps({ botId: 'bot-b', request: sharedRequest });

    await handleWecomTopicEvent(event({ msgid: 'msg-a', aibotid: 'bot-a' }), botA.deps);
    await handleWecomTopicEvent(event({ msgid: 'msg-b', aibotid: 'bot-b' }), botB.deps);

    expect(botA.received).toHaveLength(0);
    expect(botB.received).toHaveLength(1);
    expect(botB.received[0].text).toBe('Bot A 发的同步通知');
  });

  it('同进程双 Bot 处理同一帖子时串行链互不阻塞', async () => {
    let releaseA: (() => void) | undefined;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const botA = deps({
      botId: 'bot-a',
      request: (async () => {
        await gateA;
        return {
          errcode: 0,
          post_list: [{ post_id: POST, content: '给 A 的正文', creator: { type: 0, userid: 'user-1' } }],
        };
      }) as unknown as WecomTopicDeps['request'],
    });
    const botB = deps({ botId: 'bot-b' });

    const pA = handleWecomTopicEvent(event({ msgid: 'msg-a', aibotid: 'bot-a' }), botA.deps);
    // Bot A 仍在阻塞等待拉取，Bot B 处理同一帖子应立即完成而非排队等待 A。
    const pB = handleWecomTopicEvent(event({ msgid: 'msg-b', aibotid: 'bot-b' }), botB.deps);
    const botBStatus = await Promise.race([
      pB.then(() => 'done'),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 200)),
    ]);

    try {
      expect(botBStatus).toBe('done');
      expect(botB.received).toHaveLength(1);
      expect(botA.received).toHaveLength(0);
    } finally {
      releaseA!();
      await Promise.all([pA, pB]);
    }
    expect(botA.received).toHaveLength(1);
  });

  it('下游 receive 抛错时释放去重键，重投可成功且不毒化同帖后续串行链', async () => {
    let attempts = 0;
    const delivered: string[] = [];
    const { deps: d } = deps({
      receive: async (message) => {
        attempts += 1;
        if (attempts === 1) throw new Error('downstream temporary failure');
        delivered.push(message.topicReplyId ?? 'post');
      },
    });

    // 同帖三个事件连续排队：首次原帖下游失败 -> companion 重投原帖 -> 后续回复。
    const pFail = handleWecomTopicEvent(event({ msgid: 'msg-1' }), d);
    const pRetry = handleWecomTopicEvent(event({
      msgid: 'msg-2',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: POST } },
    }), d);
    const pReply = handleWecomTopicEvent(replyEvent('msg-3', 'reply-1'), d);

    await expect(pFail).rejects.toThrow('downstream temporary failure');
    await Promise.all([pRetry, pReply]);

    expect(attempts).toBe(3);
    expect(delivered).toEqual(['post', 'reply-1']);
  });
});

describe('去重表容量上限保护', () => {
  it('未过期条目超过上限时按插入顺序淘汰最早条目，未淘汰条目仍保持去重', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const { deps: d, received } = deps({ postEmoji: undefined });
      for (let i = 0; i < WECOM_TOPIC_MAX_SEEN_ENTRIES; i += 1) {
        await handleWecomTopicEvent(event({
          msgid: `msg-${i}`,
          event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: `post-${i}` } },
        }), d);
      }
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES);

      // 插入第 MAX + 1 条，触发淘汰最早的 post-0。
      await handleWecomTopicEvent(event({
        msgid: 'msg-overflow',
        event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: 'post-overflow' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 1);

      // post-1 尚未被淘汰，重投仍被去重。
      await handleWecomTopicEvent(event({
        msgid: 'msg-dup-1',
        event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'post-1' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 1);

      // post-0 已被淘汰，重投会再次被受理。
      await handleWecomTopicEvent(event({
        msgid: 'msg-reenter-0',
        event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'post-0' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('插入前先淘汰过期条目，避免容量检查误淘汰尚未过期的最早条目', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { deps: d, received } = deps({ postEmoji: undefined });

      // t=1_000_000 写入 1 条旧条目。
      await handleWecomTopicEvent(event({
        msgid: 'msg-old',
        event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: 'post-old' } },
      }), d);

      // t=1_030_000 填满剩余容量（MAX - 1 条）。
      now = 1_030_000;
      for (let i = 0; i < WECOM_TOPIC_MAX_SEEN_ENTRIES - 1; i += 1) {
        await handleWecomTopicEvent(event({
          msgid: `msg-fresh-${i}`,
          event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: `post-fresh-${i}` } },
        }), d);
      }
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES);

      // t=1_061_000：post-old 已超 60s TTL 过期，但 post-fresh-0 仅过 31s 未过期。
      now = 1_061_000;
      await handleWecomTopicEvent(event({
        msgid: 'msg-extra',
        event: { eventtype: 'topic_event', topic_event: { type: 1, post_id: 'post-extra' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 1);

      // post-old 先被 TTL 清理，容量回到上限内，post-fresh-0 不应被误淘汰。
      await handleWecomTopicEvent(event({
        msgid: 'msg-fresh-0-dup',
        event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'post-fresh-0' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 1);

      // 已过期的 post-old 可以重新受理。
      await handleWecomTopicEvent(event({
        msgid: 'msg-old-reenter',
        event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'post-old' } },
      }), d);
      expect(received).toHaveLength(WECOM_TOPIC_MAX_SEEN_ENTRIES + 2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
