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

  it('seeds visible fallbacks strictly per session thread root without leaking to unrelated roots', () => {
    seedVisibleThreadMessagesFromSession('app_1', {
      scope: 'thread',
      rootMessageId: 'om_root_prejoin',
      currentReplyTarget: { rootMessageId: 'om_root_prejoin', turnId: 'om_turn_1' },
      replyTargets: {
        om_turn_2: { rootMessageId: 'om_root_prejoin', turnId: 'om_turn_2', sourceMessageId: 'om_turn_2', inThread: true },
        om_quote_only: { rootMessageId: 'om_plain_quoted', turnId: 'om_quote_only', inThread: false },
      },
    });

    expect(getVisibleThreadMessage('app_1', 'om_root_prejoin')).toBe('om_turn_2');
    expect(getVisibleThreadMessage('app_1', 'om_plain_quoted')).toBeUndefined();
    expect(getVisibleThreadMessage('app_1', 'om_unrelated_reply_to')).toBeUndefined();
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
