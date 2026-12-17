import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/group-context-settings-store.js', () => ({ getGroupContextSettings: () => ({ enabled: false }) }));
vi.mock('../src/bot-registry.js', () => {
  const reply = vi.fn();
  const get = vi.fn();
  const request = vi.fn();
  return {
    getBotClient: () => ({
      im: { v1: { message: { reply, get } } },
      request,
    }),
    getAllBots: () => [],
    getBot: vi.fn(),
    formatLarkError: (value: unknown) => String(value),
    loadBotConfigs: () => [],
    durableImRepliesEnabled: () => false,
  };
});
vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: vi.fn(),
}));

import { getBot, getBotClient } from '../src/bot-registry.js';
import { emitHookEvent } from '../src/services/hook-runner.js';
import { replyMessage } from '../src/im/lark/client.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { clearVisibleThreadMessages, getVisibleThreadMessage, rememberVisibleThreadMessage, seedVisibleThreadMessagesFromSession } from '../src/im/lark/visible-thread-fallback.js';

const client = getBotClient('app_1') as any;
const mocks = {
  reply: client.im.v1.message.reply,
  get: client.im.v1.message.get,
  request: client.request,
  emitHookEvent: vi.mocked(emitHookEvent),
  getBot: vi.mocked(getBot),
};

describe('replyMessage invisible pre-join thread root fallback (Feishu 230050)', () => {
  beforeEach(() => {
    clearVisibleThreadMessages();
    mocks.reply.mockReset();
    mocks.get.mockReset();
    mocks.request.mockReset();
    mocks.emitHookEvent.mockReset();
    mocks.getBot.mockReset().mockReturnValue({ config: {} });
    // Default provider read: the fetched message is a live child of
    // om_root_prejoin. Individual tests override mocks.request for other shapes.
    mocks.request.mockImplementation(async (opts: { url?: string }) => {
      const id = String(opts?.url ?? '').split('/messages/')[1]?.split('?')[0] ?? 'om_unknown';
      return { code: 0, data: { items: [{ message_id: id, deleted: false, root_id: 'om_root_prejoin' }] } };
    });
  });

  afterEach(() => {
    clearVisibleThreadMessages();
  });

  it('retries in-thread reply via visible thread message when root returns { code: 230050 }', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    mocks.reply
      .mockResolvedValueOnce({ code: 230050, msg: 'The message is invisible to the operator.' })
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_bot_reply' } });

    const onReplyRejected = vi.fn();
    const replyId = await replyMessage(
      'app_1',
      'om_root_prejoin',
      'hello',
      'text',
      true,
      'uuid-1',
      undefined,
      { onReplyRejected },
    );

    expect(replyId).toBe('om_bot_reply');
    expect(onReplyRejected).not.toHaveBeenCalled();
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_root_prejoin');
    expect(mocks.reply.mock.calls[1][0].path.message_id).toBe('om_trigger_visible');
    expect(mocks.reply.mock.calls[1][0].data.reply_in_thread).toBe(true);
    expect(getVisibleThreadMessage('app_1', 'om_root_prejoin')).toBe('om_bot_reply');
  });

  it('retries in-thread reply when provider throws an error with code 230050 and topicUnavailablePolicy=stop', async () => {
    mocks.getBot.mockReturnValue({ config: { topicUnavailablePolicy: 'stop' } });
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    mocks.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes('om_root_prejoin')) {
        return { code: 230050, msg: 'The message is invisible to the operator.' };
      }
      return { code: 0, data: { items: [{ message_id: 'om_trigger_visible', deleted: false, root_id: 'om_root_prejoin' }] } };
    });
    mocks.reply
      .mockRejectedValueOnce({ response: { data: { code: 230050, msg: 'The message is invisible to the operator.' } } })
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_bot_reply_2' } });

    const replyId = await replyMessage('app_1', 'om_root_prejoin', 'hello', 'text', true);

    expect(replyId).toBe('om_bot_reply_2');
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[1][0].path.message_id).toBe('om_trigger_visible');
  });

  it('does NOT fall back when replyInThread is false (quote reply)', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    mocks.reply.mockResolvedValueOnce({ code: 230050, msg: 'The message is invisible to the operator.' });

    const onReplyRejected = vi.fn();
    await expect(
      replyMessage('app_1', 'om_root_prejoin', 'hello', 'text', false, undefined, undefined, { onReplyRejected }),
    ).rejects.toMatchObject({ code: 230050 });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(onReplyRejected).toHaveBeenCalledTimes(1);
  });

  it('calls onReplyRejected once when fallback reply also fails', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    mocks.reply
      .mockResolvedValueOnce({ code: 230050, msg: 'The message is invisible to the operator.' })
      .mockResolvedValueOnce({ code: 230002, msg: 'bot not in chat' });

    const onReplyRejected = vi.fn();
    await expect(
      replyMessage('app_1', 'om_root_prejoin', 'hello', 'text', true, undefined, undefined, { onReplyRejected }),
    ).rejects.toMatchObject({ code: 230002 });
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(onReplyRejected).toHaveBeenCalledTimes(1);
  });

  it('seeds thread anchors from the REAL persisted replyTargets shape (map key = inbound message id)', () => {
    // Production shape written by beginReplyTargetTurn for thread scope:
    // replyTargets is Record<turnId, ReplyTargetEntry>; the turn message id
    // is the KEY, and the value carries no turnId/sourceMessageId/inThread.
    seedVisibleThreadMessagesFromSession('app_1', {
      scope: 'thread',
      rootMessageId: 'om_root_prejoin',
      replyTargets: {
        om_turn_2: { updatedAt: '2026-12-07T12:00:00.000Z', senderOpenId: 'ou_sender_1' },
        om_turn_3: { updatedAt: '2026-12-07T12:05:00.000Z', senderOpenId: 'ou_sender_2' },
      },
    } as any);

    // The newest key wins (same root key is overwritten in insertion order).
    expect(getVisibleThreadMessage('app_1', 'om_root_prejoin')).toBe('om_turn_3');
    expect(getVisibleThreadMessage('app_1', 'om_unrelated_reply_to')).toBeUndefined();
  });

  it('seeds the latest inbound child from quoteTargetId for thread sessions', () => {
    seedVisibleThreadMessagesFromSession('app_1', {
      scope: 'thread',
      rootMessageId: 'om_root_prejoin',
      quoteTargetId: 'om_trigger_visible',
    } as any);

    expect(getVisibleThreadMessage('app_1', 'om_root_prejoin')).toBe('om_trigger_visible');
  });

  it('seeds chat-scope topic-alias anchors from entry.rootMessageId plus the map key and skips rootless turns', () => {
    seedVisibleThreadMessagesFromSession('app_1', {
      scope: 'chat',
      chatId: 'oc_chat_1',
      rootMessageId: 'om_chat_session_first',
      replyTargets: {
        // A turn folded from a Lark topic: value carries the topic root.
        om_chat_topic_child: { rootMessageId: 'om_plain_quoted', updatedAt: '2026-12-07T12:00:00.000Z' },
        // A plain top-level group turn: no root -> must not seed a thread anchor.
        om_plain_top_level: { updatedAt: '2026-12-07T12:01:00.000Z', senderOpenId: 'ou_sender_1' },
      },
    } as any);

    expect(getVisibleThreadMessage('app_1', 'om_plain_quoted')).toBe('om_chat_topic_child');
    expect(getVisibleThreadMessage('app_1', 'om_chat_session_first')).toBeUndefined();
  });

  it('records the bot reply under res.data.root_id when replying in-thread to a child message', async () => {
    mocks.reply.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_bot_reply_3', root_id: 'om_root_prejoin' },
    });

    await replyMessage('app_1', 'om_trigger_visible', 'hello', 'text', true);

    expect(getVisibleThreadMessage('app_1', 'om_root_prejoin')).toBe('om_bot_reply_3');
    expect(getVisibleThreadMessage('app_1', 'om_trigger_visible')).toBeUndefined();
  });

  // P1 regression (R2 review 6222402030): a cross-chat follow turn's map key
  // belongs to the FOLLOWED group's thread, never to the source session root.
  function buildThreadScopeCrossChatSession() {
    const ds: any = {
      scope: 'thread',
      chatId: 'oc_source_chat',
      larkAppId: 'app_1',
      session: {
        sessionId: 'sess_cross_chat',
        scope: 'thread',
        chatId: 'oc_source_chat',
        rootMessageId: 'om_source_root',
        replyTargets: {},
        turnReplyContexts: {},
      },
    };
    // Real writer used by the cross-chat follow admission path (daemon.ts).
    beginReplyTargetTurn(ds, undefined, 'om_followed_child', '2026-12-07T13:00:00.000Z', {
      senderOpenId: 'ou_followed_sender',
      participants: [{ openId: 'ou_followed_sender', isBot: false }],
      inThread: true,
      sourceMessageId: 'om_followed_child',
      crossChatOrigin: {
        sourceChatId: 'oc_source_chat',
        followedChatId: 'oc_followed_chat',
        followedRootMessageId: 'om_followed_root',
      },
    });
    return ds;
  }

  it('seeds cross-chat follow keys under the followed root, not the source session root', () => {
    const ds = buildThreadScopeCrossChatSession();

    seedVisibleThreadMessagesFromSession('app_1', ds.session);

    expect(getVisibleThreadMessage('app_1', 'om_followed_root')).toBe('om_followed_child');
    expect(getVisibleThreadMessage('app_1', 'om_source_root')).toBeUndefined();
  });

  it('legacy policy never redirects a source-root reply to a cross-chat child (real writer → seed → provider)', async () => {
    const ds = buildThreadScopeCrossChatSession();
    seedVisibleThreadMessagesFromSession('app_1', ds.session);
    // Default policy is legacy (mocks.getBot → { config: {} }).
    mocks.reply.mockResolvedValueOnce({ code: 230050, msg: 'The message is invisible to the operator.' });

    await expect(
      replyMessage('app_1', 'om_source_root', 'answer', 'text', true, 'uuid-cross-1'),
    ).rejects.toMatchObject({ code: 230050 });

    // The provider was only ever asked about the source root; the followed
    // group's child must not be used as the fallback target.
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_source_root');
  });

  it('client same-thread verification blocks a polluted anchor even under legacy policy', async () => {
    // Simulate a stale/corrupt map entry attributing another thread's child
    // to the source root.
    rememberVisibleThreadMessage('app_1', 'om_source_root', 'om_followed_child');
    mocks.request.mockImplementation(async ({ url }: { url: string }) => {
      if (String(url).includes('om_followed_child')) {
        return { code: 0, data: { items: [{ message_id: 'om_followed_child', deleted: false, root_id: 'om_followed_root' }] } };
      }
      return { code: 230050, msg: 'invisible' };
    });
    mocks.reply.mockRejectedValueOnce({ response: { data: { code: 230050 } } });

    await expect(
      replyMessage('app_1', 'om_source_root', 'answer', 'text', true, 'uuid-cross-2'),
    ).rejects.toMatchObject({ name: 'TopicSendError', code: 'TOPIC_SEND_CHECK_FAILED' });

    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_source_root');
  });

  it('stop policy rejects a polluted cross-chat anchor in the pre-send guard (control)', async () => {
    mocks.getBot.mockReturnValue({ config: { topicUnavailablePolicy: 'stop' } });
    rememberVisibleThreadMessage('app_1', 'om_source_root', 'om_followed_child');
    mocks.request.mockImplementation(async ({ url }: { url: string }) => {
      if (String(url).includes('om_source_root')) return { code: 230050, msg: 'invisible' };
      return { code: 0, data: { items: [{ message_id: 'om_followed_child', deleted: false, root_id: 'om_followed_root' }] } };
    });

    await expect(
      replyMessage('app_1', 'om_source_root', 'answer', 'text', true, 'uuid-cross-3'),
    ).rejects.toMatchObject({ name: 'TopicSendError' });

    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('preserves the cross-chat anchor for an explicit --into followed-root reply (legacy)', async () => {
    const ds = buildThreadScopeCrossChatSession();
    seedVisibleThreadMessagesFromSession('app_1', ds.session);
    mocks.request.mockResolvedValue({
      code: 0,
      data: { items: [{ message_id: 'om_followed_child', deleted: false, root_id: 'om_followed_root' }] },
    });
    mocks.reply
      .mockResolvedValueOnce({ code: 230050, msg: 'invisible' })
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_cross_bot_reply', root_id: 'om_followed_root' } });

    const replyId = await replyMessage('app_1', 'om_followed_root', 'answer', 'text', true, 'uuid-cross-4');

    expect(replyId).toBe('om_cross_bot_reply');
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_followed_root');
    expect(mocks.reply.mock.calls[1][0].path.message_id).toBe('om_followed_child');
    expect(mocks.reply.mock.calls[1][0].data.reply_in_thread).toBe(true);
  });

  // R4 (R3 review 6222656462, P2): the fallback is a second real provider
  // attempt, so the beforeWrite authority fence must run again immediately
  // before the fallback reply, and unknown liveness state must fail closed.
  it('re-runs beforeWrite immediately before the fallback provider attempt (positive control)', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    const beforeWrite = vi.fn(async () => undefined);
    mocks.reply
      .mockResolvedValueOnce({ code: 230050, msg: 'invisible' })
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_fb_reply' } });

    const replyId = await replyMessage(
      'app_1', 'om_root_prejoin', 'answer', 'text', true, 'uuid-bw-1',
      undefined, { beforeWrite },
    );

    expect(replyId).toBe('om_fb_reply');
    expect(beforeWrite).toHaveBeenCalledTimes(2);
    expect(typeof beforeWrite.mock.calls[0][0]).toBe('function');
    expect(typeof beforeWrite.mock.calls[1][0]).toBe('function');
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[1][0].path.message_id).toBe('om_trigger_visible');
  });

  it('aborts the fallback when the second beforeWrite refuses, without a second provider call or rejection callback', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    const beforeWrite = vi.fn()
      .mockResolvedValueOnce(undefined) // fence before the first root attempt
      .mockRejectedValueOnce(new Error('origin_revoked')); // fence before fallback
    const onReplyRejected = vi.fn();
    mocks.reply.mockRejectedValueOnce({ response: { data: { code: 230050, msg: 'invisible' } } });

    await expect(
      replyMessage(
        'app_1', 'om_root_prejoin', 'answer', 'text', true, 'uuid-bw-2',
        undefined, { beforeWrite, onReplyRejected },
      ),
    ).rejects.toThrow('origin_revoked');

    expect(beforeWrite).toHaveBeenCalledTimes(2);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_root_prejoin');
    // The authority refusal is not a provider SDK rejection.
    expect(onReplyRejected).not.toHaveBeenCalled();
  });

  it('fails closed when the fallback item lacks the explicit deleted:false liveness marker', async () => {
    rememberVisibleThreadMessage('app_1', 'om_root_prejoin', 'om_trigger_visible');
    mocks.request.mockImplementation(async ({ url }: { url: string }) => {
      if (String(url).includes('om_trigger_visible')) {
        // Same-root match but no deleted marker — state unconfirmed.
        return { code: 0, data: { items: [{ message_id: 'om_trigger_visible', root_id: 'om_root_prejoin' }] } };
      }
      return { code: 230050, msg: 'invisible' };
    });
    mocks.reply.mockResolvedValueOnce({ code: 230050, msg: 'invisible' });

    await expect(
      replyMessage('app_1', 'om_root_prejoin', 'answer', 'text', true, 'uuid-del-1'),
    ).rejects.toMatchObject({ name: 'TopicSendError', code: 'TOPIC_SEND_CHECK_FAILED' });

    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0][0].path.message_id).toBe('om_root_prejoin');
  });
});
