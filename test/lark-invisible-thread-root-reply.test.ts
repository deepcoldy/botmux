import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reply: vi.fn(),
  get: vi.fn(),
  request: vi.fn(),
  emitHookEvent: vi.fn(),
  getBot: vi.fn(),
}));

vi.mock('../src/services/group-context-settings-store.js', () => ({ getGroupContextSettings: () => ({ enabled: false }) }));
vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({
    im: { v1: { message: { reply: mocks.reply, get: mocks.get } } },
    request: mocks.request,
  }),
  getAllBots: () => [],
  getBot: mocks.getBot,
  formatLarkError: (value: unknown) => String(value),
  loadBotConfigs: () => [],
}));
vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: mocks.emitHookEvent,
}));

import { replyMessage } from '../src/im/lark/client.js';
import { clearVisibleThreadMessages, getVisibleThreadMessage, rememberVisibleThreadMessage, seedVisibleThreadMessagesFromSession } from '../src/im/lark/visible-thread-fallback.js';

describe('replyMessage invisible pre-join thread root fallback (Feishu 230050)', () => {
  beforeEach(() => {
    clearVisibleThreadMessages();
    mocks.reply.mockReset();
    mocks.get.mockReset();
    mocks.request.mockReset();
    mocks.emitHookEvent.mockReset();
    mocks.getBot.mockReset().mockReturnValue({ config: {} });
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
});
