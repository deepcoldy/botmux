/** Group deletion, gone-chat probing, and bot-owned chat disband permission checks. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const removeMock = vi.fn();
const memberRemoveMock = vi.fn();
const getMock = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({ im: { v1: { chat: { delete: (...args: any[]) => removeMock(...args) }, chatMembers: { delete: (...args: any[]) => memberRemoveMock(...args) } } } }),
}));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: (...args: any[]) => getMock(...args),
}));

import { botProvablyOwnsChat, disbandChat, leaveChat, probeChatGone, probeChatRetained } from '../src/services/groups-store.js';

beforeEach(() => {
  removeMock.mockReset();
  memberRemoveMock.mockReset();
  getMock.mockReset();
});

/** Axios/SDK HTTP non-2xx shape: the business code lives on response.data.code. */
function axiosBusinessError(code: number): Error {
  return Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { code, msg: 'x' } },
  });
}

describe('disbandChat', () => {
  it('deletes only the requested chat', async () => {
    removeMock.mockResolvedValue({ code: 0 });
    expect(await disbandChat('cli_test', 'oc_test')).toEqual({ ok: true });
    expect(removeMock).toHaveBeenCalledWith({ path: { chat_id: 'oc_test' } });
  });

  it.each([undefined, {}, { code: 230001, msg: 'denied' }])('does not claim success for %j', async result => {
    removeMock.mockResolvedValue(result);
    expect((await disbandChat('cli_test', 'oc_test')).ok).toBe(false);
  });

  it('preserves the business code from an HTTP-thrown already-dissolved error', async () => {
    removeMock.mockRejectedValue(axiosBusinessError(232009));
    const result = await disbandChat('cli_test', 'oc_test');
    expect(result).toEqual({ ok: false, error: expect.stringContaining('(code: 232009)') });
  });
});

describe('leaveChat', () => {
  it('preserves the business code from an HTTP-thrown not-in-chat error', async () => {
    memberRemoveMock.mockRejectedValue(axiosBusinessError(230002));
    const result = await leaveChat('cli_test', 'oc_test');
    expect(result).toEqual({ ok: false, error: expect.stringContaining('(code: 230002)') });
  });
});

// Response shapes observed on real chats: a disbanded chat and one the bot was
// removed from both still answer chat info with code 0.
const info = (chatStatus: string) => ({ code: 0, data: { chat_status: chatStatus, bot_count: '0' } });
const inChat = (isInChat: boolean) => ({ code: 0, data: { is_in_chat: isInChat } });

describe('probeChatGone', () => {
  function answer(chat: unknown, member?: unknown) {
    getMock.mockImplementation(async (_client: unknown, path: string) => {
      const value = path.endsWith('/members/is_in_chat') ? member : chat;
      if (value instanceof Error) throw value;
      return value;
    });
  }

  it.each(['dissolved', 'dissolved_save'])('reports a %s chat as disbanded', async status => {
    answer(info(status));
    expect(await probeChatGone('cli_test', 'oc_test')).toBe('disbanded');
  });

  it('reports a normal chat without this bot as bot_removed', async () => {
    answer(info('normal'), inChat(false));
    expect(await probeChatGone('cli_test', 'oc_test')).toBe('bot_removed');
    expect(getMock).toHaveBeenCalledWith(expect.anything(), '/open-apis/im/v1/chats/oc_test/members/is_in_chat');
  });

  it.each([
    ['a chat the bot is still in', info('normal'), inChat(true)],
    ['a chat info error', { code: 99992356, msg: 'invalid chat' }, inChat(false)],
    ['a missing status', { code: 0, data: {} }, inChat(false)],
    ['a membership error', info('normal'), { code: 232011, msg: 'operator not in chat' }],
    ['a membership answer without the flag', info('normal'), { code: 0, data: {} }],
    ['a thrown request', new Error('network'), inChat(false)],
  ])('never reports gone for %s', async (_label, chat, member) => {
    answer(chat, member);
    expect(await probeChatGone('cli_test', 'oc_test')).toBeUndefined();
  });
});

describe('probeChatRetained', () => {
  function answer(chat: unknown, member?: unknown) {
    getMock.mockImplementation(async (_client: unknown, path: string) => {
      const value = path.endsWith('/members/is_in_chat') ? member : chat;
      if (value instanceof Error) throw value;
      return value;
    });
  }

  it('proves retention only for a normal chat with the bot still present', async () => {
    answer(info('normal'), inChat(true));
    expect(await probeChatRetained('cli_test', 'oc_test')).toBe(true);
  });

  it.each([
    ['dissolved_save membership remains true', info('dissolved_save'), inChat(true)],
    ['normal chat without the bot', info('normal'), inChat(false)],
    ['chat info error', { code: 99992356, msg: 'invalid chat' }, inChat(true)],
    ['thrown request', new Error('network'), inChat(true)],
  ])('returns unknown rather than positive retention for %s', async (_label, chat, member) => {
    answer(chat, member);
    expect(await probeChatRetained('cli_test', 'oc_test')).toBeUndefined();
  });
});

describe('botProvablyOwnsChat', () => {
  const botOwned = {
    chat_mode: 'group', chat_status: 'normal', group_message_type: 'chat',
    bot_count: '1', user_count: '3', agent_count: '0', external: false,
  };
  const answer = (data: Record<string, unknown>, code = 0) =>
    getMock.mockResolvedValue({ code, msg: code ? 'error' : 'success', data });

  it.each([['group', botOwned], ['topic group', { ...botOwned, chat_mode: 'topic', group_message_type: 'thread' }]])(
    'accepts a %s with no owner and no other bot', async (_shape, data) => {
      answer(data);
      expect(await botProvablyOwnsChat('cli_test', 'oc_test')).toBe(true);
      expect(getMock).toHaveBeenCalledWith(expect.anything(), '/open-apis/im/v1/chats/oc_test', {}, { timeoutMs: expect.any(Number) });
    });

  it.each([
    ['a human owner', { ...botOwned, owner_id_type: 'open_id', owner_id: 'ou_owner' }],
    ['an owner id alone', { ...botOwned, owner_id: 'ou_owner' }],
    ['an owner id type alone', { ...botOwned, owner_id_type: 'open_id' }],
    ['a second bot', { ...botOwned, bot_count: '2' }],
    ['no bot count', { ...botOwned, bot_count: undefined }],
    ['an agent', { ...botOwned, agent_count: '1' }],
    ['no agent count', { ...botOwned, agent_count: undefined }],
    ['a dissolved group', { ...botOwned, chat_status: 'dissolved' }],
    ['a DM', { ...botOwned, chat_mode: 'p2p' }],
  ])('refuses %s', async (_shape, data) => {
    answer(data);
    expect(await botProvablyOwnsChat('cli_test', 'oc_test')).toBe(false);
  });

  it('refuses when Feishu answers with an error or not at all', async () => {
    answer(botOwned, 232011);
    expect(await botProvablyOwnsChat('cli_test', 'oc_test')).toBe(false);
    getMock.mockRejectedValue(new Error('timeout of 10000ms exceeded'));
    expect(await botProvablyOwnsChat('cli_test', 'oc_test')).toBe(false);
  });
});
